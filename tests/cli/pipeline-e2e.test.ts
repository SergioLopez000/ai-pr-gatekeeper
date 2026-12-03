import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { CliProcessRunnerFn } from '../../src/adapters/agy-cli/agy-cli-reviewer.adapter.js';
import type {
  HttpFetchFn,
  HttpResponseLike,
} from '../../src/adapters/github/github-pr-context.adapter.js';
import { LIBROS_LEIDOS_BOARD_CONFIG } from '../../src/adapters/github/github-promotion-finalizer.adapter.js';
import { runCollectSnapshotCli } from '../../src/cli/collect-snapshot.cli.js';
import {
  PrivilegeSeparationError,
  runEvaluateSnapshotCli,
} from '../../src/cli/evaluate-snapshot.cli.js';
import { runFinalizePromotionCli } from '../../src/cli/finalize-promotion.cli.js';
import { runPublishVerdictCli } from '../../src/cli/publish-verdict.cli.js';

function jsonResponse(body: unknown, status = 200): HttpResponseLike {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async json() {
      return body;
    },
  };
}

describe('Gatekeeper 4-stage CLI pipeline E2E', () => {
  let tempRoot = '';
  let workspaceRoot = '';

  before(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gatekeeper-e2e-'));
    workspaceRoot = path.join(tempRoot, 'target-repo');
    await fs.mkdir(path.join(workspaceRoot, 'app', 'src', 'main', 'java', 'com', 'books'), {
      recursive: true,
    });
    await fs.mkdir(path.join(workspaceRoot, 'openspec', 'specs', 'book-library'), {
      recursive: true,
    });

    await fs.writeFile(
      path.join(workspaceRoot, 'app', 'src', 'main', 'java', 'com', 'books', 'SearchBooks.kt'),
      'fun filterBooks(query: String): List<String> = emptyList()\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(workspaceRoot, 'openspec', 'specs', 'book-library', 'spec.md'),
      '# Book Library Spec\nSearch matches title or author case-insensitively.\n',
      'utf8'
    );
  });

  after(async () => {
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('executes collect -> evaluate -> publish -> finalize end-to-end for Libros Leidos promotion', async () => {
    const snapshotPath = path.join(tempRoot, 'snapshot.json');
    const verdictPath = path.join(tempRoot, 'verdict.json');
    const githubOutputPath = path.join(tempRoot, 'github-output.txt');
    const summaryPath = path.join(tempRoot, 'step-summary.md');

    const postedComments: string[] = [];
    const addedLabels: string[][] = [];
    let movedToOptionId = '';

    const fetchFn: HttpFetchFn = async (url, init) => {
      const method = init?.method ?? 'GET';

      if (
        method === 'GET' &&
        url.includes('/repos/SergioLopez000/android-book-tracker/compare/main...sha-dev-17')
      ) {
        return jsonResponse({
          commits: [
            {
              sha: 'sha-dev-17',
              commit: {
                message: 'Merge pull request #21 from SergioLopez000/feat/17-search-title',
              },
              author: { login: 'SergioLopez000' },
            },
          ],
          files: [
            {
              filename: 'app/src/main/java/com/books/SearchBooks.kt',
              status: 'modified',
              additions: 12,
              deletions: 2,
              patch: '@@ -1 +1 @@\n+fun filterBooks(query: String) = items.filter { true }',
            },
          ],
        });
      }

      if (
        method === 'GET' &&
        url.endsWith('/repos/SergioLopez000/android-book-tracker/commits/sha-dev-17/check-runs?per_page=100')
      ) {
        return jsonResponse({
          check_runs: [{ name: 'ci-gate', status: 'completed', conclusion: 'success' }],
        });
      }

      if (
        method === 'GET' &&
        url.endsWith('/repos/SergioLopez000/android-book-tracker/issues/17')
      ) {
        return jsonResponse({
          number: 17,
          title: 'feat: search by title or author',
          body: 'As a user, I want to search my list.',
          labels: [{ name: 'type:feature' }, { name: 'test:unit' }],
        });
      }

      if (
        method === 'GET' &&
        url.includes('/repos/SergioLopez000/android-book-tracker/issues/17/comments')
      ) {
        return jsonResponse([]);
      }

      if (
        method === 'POST' &&
        url.endsWith('/repos/SergioLopez000/android-book-tracker/issues/17/comments')
      ) {
        postedComments.push(init?.body ?? '');
        return jsonResponse({ id: 501 }, 201);
      }

      if (
        method === 'POST' &&
        url.endsWith('/repos/SergioLopez000/android-book-tracker/issues/17/labels')
      ) {
        const parsed = JSON.parse(init?.body ?? '{}') as { labels: string[] };
        addedLabels.push(parsed.labels);
        return jsonResponse([{ name: 'qa:approved' }]);
      }

      if (method === 'POST' && url.endsWith('/graphql')) {
        const parsed = JSON.parse(init?.body ?? '{}') as {
          query: string;
          variables: { o?: string };
        };

        if (parsed.query.includes('repository(owner:$owner,name:$name)')) {
          return jsonResponse({
            data: {
              repository: {
                issue: {
                  id: 'ISSUE_17',
                  projectItems: {
                    nodes: [
                      {
                        id: 'PVTI_17',
                        project: { id: LIBROS_LEIDOS_BOARD_CONFIG.projectId },
                        fieldValueByName: {
                          optionId: LIBROS_LEIDOS_BOARD_CONFIG.options.inDevQa,
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }

        if (parsed.query.includes('updateProjectV2ItemFieldValue')) {
          movedToOptionId = parsed.variables.o ?? '';
          return jsonResponse({
            data: {
              updateProjectV2ItemFieldValue: {
                projectV2Item: { id: 'PVTI_17' },
              },
            },
          });
        }
      }

      return jsonResponse({ message: 'Not Found' }, 404);
    };

    const processRunner: CliProcessRunnerFn = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        status: 'success',
        response: JSON.stringify({
          recommendation: 'APPROVE',
          summary: 'Search filter and unit tests meet OpenSpec criteria.',
          specCompliance: { satisfied: true, rationale: 'Matches search spec.' },
          testQuality: { adequate: true, rationale: 'Unit tests cover title and author.' },
          findings: [],
        }),
      }),
      stderr: '',
    });

    // Stage 1: Collect read-only snapshot
    const snapshot = await runCollectSnapshotCli({
      env: {
        GITHUB_READ_TOKEN: 'ghs_readonly_token',
        GATEKEEPER_REPOSITORY: 'SergioLopez000/android-book-tracker',
        GATEKEEPER_HEAD_SHA: 'sha-dev-17',
        GATEKEEPER_PULL_NUMBER: '0',
        GATEKEEPER_BASE_REF: 'main',
        GATEKEEPER_HEAD_REF: 'dev',
        GATEKEEPER_SNAPSHOT_PATH: snapshotPath,
      },
      fetchFn,
    });
    assert.equal(snapshot.linkedTickets?.[0]?.number, 17);

    // Stage 2: Evaluate in clean-room (zero write tokens)
    const verdict = await runEvaluateSnapshotCli({
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: process.env.HOME ?? '/tmp',
        GATEKEEPER_SNAPSHOT_PATH: snapshotPath,
        GATEKEEPER_WORKSPACE_ROOT: workspaceRoot,
        GATEKEEPER_VERDICT_PATH: verdictPath,
        GITHUB_OUTPUT: githubOutputPath,
      },
      processRunner,
    });

    assert.equal(verdict.decision, 'APPROVE');
    assert.deepEqual(verdict.linkedTicketNumbers, [17]);
    const outputFile = await fs.readFile(githubOutputPath, 'utf8');
    assert.match(outputFile, /^decision=APPROVE$/m);
    assert.match(outputFile, /^risk_level=LOW$/m);
    assert.match(outputFile, /^should_fail_check=false$/m);
    assert.match(outputFile, /^linked_tickets=17$/m);

    // Stage 3: Publish commit-bound verdict
    const publishResult = await runPublishVerdictCli({
      env: {
        PUBLISHER_TOKEN: 'ghs_publisher_token',
        GATEKEEPER_REPOSITORY: 'SergioLopez000/android-book-tracker',
        GATEKEEPER_HEAD_SHA: 'sha-dev-17',
        GATEKEEPER_PULL_NUMBER: '0',
        GATEKEEPER_FAIL_MODE: 'promotion-gate',
        GATEKEEPER_VERDICT_PATH: verdictPath,
        GITHUB_STEP_SUMMARY: summaryPath,
      },
      fetchFn,
    });

    assert.equal(publishResult.exitCode, 0);
    assert.equal(postedComments.length, 1);
    const summaryContent = await fs.readFile(summaryPath, 'utf8');
    assert.ok(summaryContent.includes('AI QA Gatekeeper: APPROVED'));

    // Stage 4: Finalize promotion (qa:approved + Project #2 Done)
    const outcomes = await runFinalizePromotionCli({
      env: {
        ISSUE_WRITE_TOKEN: 'ghs_issue_token',
        PROJECT_TOKEN: 'ghp_project_token',
        GATEKEEPER_REPOSITORY: 'SergioLopez000/android-book-tracker',
        GATEKEEPER_HEAD_SHA: 'sha-dev-17',
        GATEKEEPER_TICKET_NUMBERS: '17',
      },
      fetchFn,
    });

    assert.deepEqual(outcomes, [
      { issueNumber: 17, labelAdded: true, boardTransition: 'moved' },
    ]);
    assert.deepEqual(addedLabels, [['qa:approved']]);
    assert.equal(movedToOptionId, LIBROS_LEIDOS_BOARD_CONFIG.options.done);
  });

  it('rejects evaluate-snapshot immediately when write credentials are present in env', async () => {
    let agyInvoked = false;

    await assert.rejects(
      () =>
        runEvaluateSnapshotCli({
          env: {
            GATEKEEPER_SNAPSHOT_PATH: path.join(tempRoot, 'missing.json'),
            GATEKEEPER_WORKSPACE_ROOT: workspaceRoot,
            GATEKEEPER_VERDICT_PATH: path.join(tempRoot, 'never.json'),
            PUBLISHER_TOKEN: 'ghs_leaked_write_token',
          },
          processRunner: async () => {
            agyInvoked = true;
            return { exitCode: 0, stdout: '{}', stderr: '' };
          },
        }),
      PrivilegeSeparationError
    );

    await assert.rejects(
      () =>
        runEvaluateSnapshotCli({
          env: {
            GATEKEEPER_SNAPSHOT_PATH: path.join(tempRoot, 'missing.json'),
            GATEKEEPER_WORKSPACE_ROOT: workspaceRoot,
            GATEKEEPER_VERDICT_PATH: path.join(tempRoot, 'never.json'),
            GITHUB_APP_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----',
          },
          processRunner: async () => {
            agyInvoked = true;
            return { exitCode: 0, stdout: '{}', stderr: '' };
          },
        }),
      PrivilegeSeparationError
    );

    assert.equal(agyInvoked, false);
  });

  it('applies strict vs promotion-gate exit codes for ESCALATE_HUMAN and REQUEST_CHANGES', async () => {
    const escalateVerdictPath = path.join(tempRoot, 'escalate-verdict.json');
    const rejectVerdictPath = path.join(tempRoot, 'reject-verdict.json');

    await fs.writeFile(
      escalateVerdictPath,
      JSON.stringify({
        repository: 'SergioLopez000/android-book-tracker',
        pullNumber: 0,
        headSha: 'sha-escalate',
        decision: 'ESCALATE_HUMAN',
        githubReviewEvent: 'COMMENT',
        shouldFailStatusCheck: true,
        riskLevel: 'CRITICAL',
        reasons: ['Ticket #9 requires manual QA.'],
        summary: 'Awaiting manual TalkBack pass.',
        findings: [],
        linkedTicketNumbers: [9],
      }),
      'utf8'
    );

    await fs.writeFile(
      rejectVerdictPath,
      JSON.stringify({
        repository: 'SergioLopez000/android-book-tracker',
        pullNumber: 0,
        headSha: 'sha-reject',
        decision: 'REQUEST_CHANGES',
        githubReviewEvent: 'REQUEST_CHANGES',
        shouldFailStatusCheck: true,
        riskLevel: 'LOW',
        reasons: ['Missing unit tests.'],
        summary: 'Blocked.',
        findings: [],
        linkedTicketNumbers: [9],
      }),
      'utf8'
    );

    const fetchFn: HttpFetchFn = async (url, init) => {
      if (init?.method === 'GET' && url.includes('/comments')) {
        return jsonResponse([]);
      }
      if (init?.method === 'POST' && url.includes('/comments')) {
        return jsonResponse({ id: 1 }, 201);
      }
      return jsonResponse({}, 404);
    };

    const strictEscalate = await runPublishVerdictCli({
      env: {
        PUBLISHER_TOKEN: 'ghs_pub',
        GATEKEEPER_REPOSITORY: 'SergioLopez000/android-book-tracker',
        GATEKEEPER_HEAD_SHA: 'sha-escalate',
        GATEKEEPER_PULL_NUMBER: '0',
        GATEKEEPER_FAIL_MODE: 'strict',
        GATEKEEPER_VERDICT_PATH: escalateVerdictPath,
      },
      fetchFn,
    });
    assert.equal(strictEscalate.exitCode, 1);

    const promotionEscalate = await runPublishVerdictCli({
      env: {
        PUBLISHER_TOKEN: 'ghs_pub',
        GATEKEEPER_REPOSITORY: 'SergioLopez000/android-book-tracker',
        GATEKEEPER_HEAD_SHA: 'sha-escalate',
        GATEKEEPER_PULL_NUMBER: '0',
        GATEKEEPER_FAIL_MODE: 'promotion-gate',
        GATEKEEPER_VERDICT_PATH: escalateVerdictPath,
      },
      fetchFn,
    });
    assert.equal(promotionEscalate.exitCode, 0);

    const promotionReject = await runPublishVerdictCli({
      env: {
        PUBLISHER_TOKEN: 'ghs_pub',
        GATEKEEPER_REPOSITORY: 'SergioLopez000/android-book-tracker',
        GATEKEEPER_HEAD_SHA: 'sha-reject',
        GATEKEEPER_PULL_NUMBER: '0',
        GATEKEEPER_FAIL_MODE: 'promotion-gate',
        GATEKEEPER_VERDICT_PATH: rejectVerdictPath,
      },
      fetchFn,
    });
    assert.equal(promotionReject.exitCode, 1);
  });
});
