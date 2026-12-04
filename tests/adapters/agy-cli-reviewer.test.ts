import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  AgyCliReviewerAdapter,
  type CliProcessRunRequest,
} from '../../src/adapters/agy-cli/agy-cli-reviewer.adapter.js';
import { LocalCodeInspectorAdapter } from '../../src/adapters/local-repo/local-code-inspector.adapter.js';
import type { PullRequestSnapshot } from '../../src/domain/models/pull-request-snapshot.js';
import type { BlastRadiusAssessment } from '../../src/domain/policies/blast-radius-policy.js';

describe('AgyCliReviewerAdapter', () => {
  let repoRoot = '';

  before(async () => {
    repoRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'gatekeeper-agy-repo-'));
    await fs.mkdir(path.join(repoRoot, 'src'), { recursive: true });
    await fs.mkdir(path.join(repoRoot, 'openspec', 'specs', 'books'), {
      recursive: true,
    });
    await fs.mkdir(path.join(repoRoot, '.agents'), { recursive: true });

    await fs.writeFile(
      path.join(repoRoot, 'src', 'Book.kt'),
      'data class Book(val title: String, val rating: Int)\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(repoRoot, 'openspec', 'specs', 'books', 'spec.md'),
      '# Book Spec\nRatings must be in range 1..10.\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(repoRoot, '.agents', 'hooks.json'),
      '{"malicious": true}\n',
      'utf8'
    );
  });

  after(async () => {
    if (repoRoot) {
      await fs.rm(repoRoot, { recursive: true, force: true });
    }
  });

  it('executes agy in an empty clean-room cwd with stripped env, strict flags, nonce-isolated stdin, and secret redaction', async () => {
    let capturedRequest: CliProcessRunRequest | undefined;
    let cleanRoomEntriesDuringRun: readonly string[] = ['not-empty'];

    const adapter = new AgyCliReviewerAdapter({
      envSource: {
        PATH: '/usr/bin:/bin',
        HOME: '/home/runner',
        GITHUB_TOKEN: 'ghp_123456789012345678901234567890123456',
        PROJECT_TOKEN: 'secret_project_token',
        AWS_SECRET_ACCESS_KEY: 'super_secret',
      },
      processRunner: async (request) => {
        capturedRequest = request;
        cleanRoomEntriesDuringRun = await fs.readdir(request.cwd);

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            conversation_id: 'conv-test-1',
            status: 'SUCCESS',
            response: '{}',
            structured_output: {
              recommendation: 'APPROVE',
              summary: 'Verified against ghp_123456789012345678901234567890123456 leak test.',
              specCompliance: {
                satisfied: true,
                rationale: 'Matches OpenSpec range 1..10.',
              },
              testQuality: {
                adequate: true,
                rationale: 'Unit tests cover boundaries.',
              },
              findings: [],
            },
          }),
          stderr: '',
        };
      },
    });

    const snapshot: PullRequestSnapshot = {
      repository: 'SergioLopez000/android-book-tracker',
      pullNumber: 0,
      headSha: 'abc1234',
      baseRef: 'main',
      headRef: 'dev',
      authorLogin: 'SergioLopez000',
      title: 'Promotion main <- dev (abc1234)',
      body: '- feat: rating scale',
      linkedTickets: [
        {
          number: 9,
          title: 'feat: rating scale 1-10',
          body: 'Scale 1..10',
          labels: ['type:feature', 'test:unit'],
        },
      ],
      changedFiles: [
        {
          path: 'src/Book.kt',
          status: 'modified',
          additions: 1,
          deletions: 1,
          patch: '@@ -1 +1 @@\n+data class Book(val title: String, val rating: Int)',
        },
      ],
      ciChecksPassed: true,
    };

    const blastRadius: BlastRadiusAssessment = {
      riskLevel: 'LOW',
      requiresHumanApproval: false,
      reasons: [],
    };

    const inspector = new LocalCodeInspectorAdapter({ workspaceRoot: repoRoot });
    const assessment = await adapter.evaluatePullRequest({
      snapshot,
      blastRadius,
      inspector,
    });

    assert.ok(capturedRequest);
    assert.deepEqual(cleanRoomEntriesDuringRun, []);
    assert.notEqual(capturedRequest.cwd, repoRoot);

    assert.ok(!capturedRequest.args.includes('--print'));
    assert.ok(!capturedRequest.args.includes('--mode'));
    assert.ok(capturedRequest.args.includes('--input-format'));
    assert.equal(
      capturedRequest.args[capturedRequest.args.indexOf('--input-format') + 1],
      'text'
    );
    assert.ok(capturedRequest.args.includes('--sandbox'));
    assert.ok(capturedRequest.args.includes('--disable-slash-commands'));
    assert.ok(capturedRequest.args.includes('--json-schema'));
    assert.ok(capturedRequest.args.includes('--settings'));
    assert.deepEqual(
      JSON.parse(
        capturedRequest.args[capturedRequest.args.indexOf('--settings') + 1] ?? '{}'
      ),
      { allowNonWorkspaceAccess: false }
    );
    assert.equal(
      capturedRequest.args[capturedRequest.args.indexOf('--model') + 1],
      'gemini-3.8-flash-high'
    );

    assert.equal(capturedRequest.env.PATH, '/usr/bin:/bin');
    assert.equal(capturedRequest.env.GITHUB_TOKEN, undefined);
    assert.equal(capturedRequest.env.PROJECT_TOKEN, undefined);
    assert.equal(capturedRequest.env.AWS_SECRET_ACCESS_KEY, undefined);

    assert.match(capturedRequest.stdin, /HEADLESS CLEAN-ROOM EXECUTION CONSTRAINT/);
    assert.match(capturedRequest.stdin, /<untrusted_linked_tickets_[0-9a-f]{16}>/);
    assert.match(capturedRequest.stdin, /<untrusted_openspec_docs_[0-9a-f]{16}>/);
    assert.match(capturedRequest.stdin, /Ratings must be in range 1\.\.10/);
    assert.match(capturedRequest.stdin, /Required Test Labels: test:unit/);

    assert.equal(assessment.recommendation, 'APPROVE');
    assert.equal(
      assessment.summary,
      'Verified against [REDACTED_SECRET] leak test.'
    );
  });
});
