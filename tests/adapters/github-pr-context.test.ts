import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  GitHubPullRequestContextAdapter,
  resolveIssueNumbersFromText,
  StalePullRequestHeadError,
  type HttpFetchFn,
  type HttpResponseLike,
} from '../../src/adapters/github/github-pr-context.adapter.js';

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

describe('GitHubPullRequestContextAdapter', () => {
  it('loads sanitized PR snapshot, linked issue, renamed file metadata, and ignores self check runs', async () => {
    const fetchFn: HttpFetchFn = async (url) => {
      if (url.endsWith('/repos/acme/billing/pulls/42')) {
        return jsonResponse({
          title: 'Fix rounding\u202E bug',
          body: 'Implements rounding fix.\r\nCloses #18',
          head: { sha: 'sha-head-42', ref: 'feat/rounding' },
          base: { ref: 'main' },
          user: { login: 'coding-agent[bot]' },
        });
      }

      if (url.includes('/repos/acme/billing/pulls/42/files')) {
        return jsonResponse([
          {
            filename: 'src/billing/round.ts',
            previous_filename: 'src/legacy/round.ts',
            status: 'renamed',
            additions: 5,
            deletions: 2,
            patch: '@@ -1,2 +1,5 @@\n+return Math.round(v);\u202E',
          },
        ]);
      }

      if (url.includes('/repos/acme/billing/commits/sha-head-42/check-runs')) {
        return jsonResponse({
          check_runs: [
            { name: 'build', status: 'completed', conclusion: 'success' },
            { name: 'unit-tests', status: 'completed', conclusion: 'success' },
            { name: 'ai-pr-gatekeeper', status: 'in_progress', conclusion: null },
          ],
        });
      }

      if (url.endsWith('/repos/acme/billing/issues/18')) {
        return jsonResponse({
          title: 'Invoice rounding precision',
          body: 'Round totals to 2 decimals.',
        });
      }

      return jsonResponse({ message: 'Not Found' }, 404);
    };

    const adapter = new GitHubPullRequestContextAdapter({
      token: 'ghs_test_token',
      selfCheckNames: ['ai-pr-gatekeeper'],
      fetchFn,
    });

    const snapshot = await adapter.loadSnapshot({
      repository: 'acme/billing',
      pullNumber: 42,
      expectedHeadSha: 'sha-head-42',
    });

    assert.equal(snapshot.headSha, 'sha-head-42');
    assert.equal(snapshot.title, 'Fix rounding bug');
    assert.equal(snapshot.ciChecksPassed, true);
    assert.equal(
      snapshot.linkedIssueBody,
      'Invoice rounding precision\n\nRound totals to 2 decimals.'
    );
    assert.equal(snapshot.changedFiles.length, 1);
    assert.equal(snapshot.changedFiles[0]?.previousPath, 'src/legacy/round.ts');
    assert.equal(snapshot.changedFiles[0]?.status, 'renamed');
    assert.equal(snapshot.changedFiles[0]?.patch, '@@ -1,2 +1,5 @@\n+return Math.round(v);');
  });

  it('throws StalePullRequestHeadError when expectedHeadSha mismatches head.sha', async () => {
    const fetchFn: HttpFetchFn = async () =>
      jsonResponse({
        title: 'PR title',
        body: '',
        head: { sha: 'newer-commit-sha', ref: 'feat/x' },
        base: { ref: 'main' },
        user: { login: 'dev' },
      });

    const adapter = new GitHubPullRequestContextAdapter({ fetchFn });

    await assert.rejects(
      () =>
        adapter.loadSnapshot({
          repository: 'acme/billing',
          pullNumber: 42,
          expectedHeadSha: 'stale-commit-sha',
        }),
      StalePullRequestHeadError
    );
  });

  it('marks ciChecksPassed false when an external check fails or when zero external check runs exist', async () => {
    const failingChecksFetch: HttpFetchFn = async (url) => {
      if (url.endsWith('/pulls/7')) {
        return jsonResponse({
          title: 'Test failing check',
          body: '',
          head: { sha: 'sha-7', ref: 'feat/a' },
          base: { ref: 'main' },
          user: { login: 'dev' },
        });
      }
      if (url.includes('/files')) {
        return jsonResponse([]);
      }
      if (url.includes('/check-runs')) {
        return jsonResponse({
          check_runs: [{ name: 'unit-tests', status: 'completed', conclusion: 'failure' }],
        });
      }
      return jsonResponse({}, 404);
    };

    const failingAdapter = new GitHubPullRequestContextAdapter({
      fetchFn: failingChecksFetch,
    });
    const failedSnapshot = await failingAdapter.loadSnapshot({
      repository: 'acme/billing',
      pullNumber: 7,
    });
    assert.equal(failedSnapshot.ciChecksPassed, false);

    const noExternalChecksFetch: HttpFetchFn = async (url) => {
      if (url.endsWith('/pulls/8')) {
        return jsonResponse({
          title: 'No CI configured',
          body: '',
          head: { sha: 'sha-8', ref: 'feat/b' },
          base: { ref: 'main' },
          user: { login: 'dev' },
        });
      }
      if (url.includes('/files')) {
        return jsonResponse([]);
      }
      if (url.includes('/check-runs')) {
        return jsonResponse({
          check_runs: [{ name: 'ai-pr-gatekeeper', status: 'in_progress', conclusion: null }],
        });
      }
      return jsonResponse({}, 404);
    };

    const emptyCiAdapter = new GitHubPullRequestContextAdapter({
      selfCheckNames: ['ai-pr-gatekeeper'],
      fetchFn: noExternalChecksFetch,
    });
    const noCiSnapshot = await emptyCiAdapter.loadSnapshot({
      repository: 'acme/billing',
      pullNumber: 8,
    });
    assert.equal(noCiSnapshot.ciChecksPassed, false);
  });

  it('loads promotion range snapshot for Libros Leidos, resolving issue #9 from merge commit and checking human manual QA comments', async () => {
    assert.deepEqual(
      resolveIssueNumbersFromText([
        'Merge pull request #14 from SergioLopez000/feat/9-rating-scale',
      ]),
      [9]
    );

    const fetchFn: HttpFetchFn = async (url) => {
      if (url.includes('/repos/SergioLopez000/android-book-tracker/compare/main...sha-dev-9')) {
        return jsonResponse({
          commits: [
            {
              sha: 'sha-dev-9',
              commit: {
                message: 'Merge pull request #14 from SergioLopez000/feat/9-rating-scale',
              },
              author: { login: 'SergioLopez000' },
            },
          ],
          files: [
            {
              filename: 'app/src/main/java/com/books/RatingSelector.kt',
              status: 'modified',
              additions: 30,
              deletions: 10,
              patch: '@@ -1,2 +1,5 @@\n+val rating = 7',
            },
          ],
        });
      }

      if (url.endsWith('/repos/SergioLopez000/android-book-tracker/commits/sha-dev-9/check-runs?per_page=100')) {
        return jsonResponse({
          check_runs: [
            { name: 'ci-gate', status: 'completed', conclusion: 'success' },
          ],
        });
      }

      if (url.endsWith('/repos/SergioLopez000/android-book-tracker/issues/9')) {
        return jsonResponse({
          number: 9,
          title: 'feat: rating scale 1-10 with numeric selector',
          body: '## Acceptance criteria\n- Given an existing book...',
          labels: [{ name: 'type:feature' }, { name: 'test:unit' }, { name: 'test:manual' }],
        });
      }

      if (url.endsWith('/repos/SergioLopez000/android-book-tracker/issues/9/comments?per_page=100')) {
        return jsonResponse([
          {
            body: 'Manual QA approved by bot',
            user: { login: 'automation[bot]', type: 'Bot' },
          },
          {
            body: 'Exploratory testing completed in dev with TalkBack enabled.',
            user: { login: 'SergioLopez000', type: 'User' },
          },
        ]);
      }

      return jsonResponse({ message: 'Not Found' }, 404);
    };

    const adapter = new GitHubPullRequestContextAdapter({ fetchFn });
    const snapshot = await adapter.loadPromotionSnapshot({
      repository: 'SergioLopez000/android-book-tracker',
      baseRef: 'main',
      headSha: 'sha-dev-9',
      headRef: 'dev',
    });

    assert.equal(snapshot.pullNumber, 0);
    assert.equal(snapshot.ciChecksPassed, true);
    assert.equal(snapshot.linkedTickets?.length, 1);
    assert.equal(snapshot.linkedTickets?.[0]?.number, 9);
    assert.deepEqual(snapshot.linkedTickets?.[0]?.labels, [
      'type:feature',
      'test:unit',
      'test:manual',
    ]);
    assert.equal(snapshot.linkedTickets?.[0]?.hasManualVerificationComment, true);
  });

  it('ignores prefixed/suffix self check runs and honors requiredCheckNames with non-gating runs in progress', async () => {
    const fetchFn: HttpFetchFn = async (url) => {
      if (url.includes('/compare/main...sha-dev-10')) {
        return jsonResponse({
          commits: [
            {
              sha: 'sha-dev-10',
              commit: { message: 'ci(promote): pin gatekeeper' },
              author: { login: 'SergioLopez000' },
            },
          ],
          files: [
            {
              filename: '.github/workflows/promote.yml',
              status: 'modified',
              additions: 2,
              deletions: 1,
            },
          ],
        });
      }

      if (url.endsWith('/commits/sha-dev-10/check-runs?per_page=100')) {
        return jsonResponse({
          check_runs: [
            {
              name: 'ci-gate',
              status: 'completed',
              conclusion: 'failure',
              started_at: '2026-12-03T10:00:00Z',
            },
            {
              name: 'ci-gate',
              status: 'completed',
              conclusion: 'success',
              started_at: '2026-12-03T10:05:00Z',
            },
            {
              name: 'e2e-tests',
              status: 'in_progress',
              conclusion: null,
              started_at: '2026-12-03T10:06:00Z',
            },
            {
              name: 'AI QA Gate (dev -> main)',
              status: 'in_progress',
              conclusion: null,
              started_at: '2026-12-03T10:07:00Z',
            },
            {
              name: 'gatekeeper / Exogenous AI PR Review',
              status: 'in_progress',
              conclusion: null,
              started_at: '2026-12-03T10:07:00Z',
            },
          ],
        });
      }

      return jsonResponse({ message: 'Not Found' }, 404);
    };

    const requiredAdapter = new GitHubPullRequestContextAdapter({
      selfCheckNames: ['ai-qa-gate', 'ai qa gate', 'exogenous ai pr review'],
      requiredCheckNames: ['ci-gate'],
      fetchFn,
    });
    const okSnapshot = await requiredAdapter.loadPromotionSnapshot({
      repository: 'SergioLopez000/android-book-tracker',
      baseRef: 'main',
      headSha: 'sha-dev-10',
      headRef: 'dev',
    });
    assert.equal(okSnapshot.ciChecksPassed, true);

    const allChecksAdapter = new GitHubPullRequestContextAdapter({
      selfCheckNames: ['ai-qa-gate', 'ai qa gate', 'exogenous ai pr review'],
      fetchFn,
    });
    const blockedSnapshot = await allChecksAdapter.loadPromotionSnapshot({
      repository: 'SergioLopez000/android-book-tracker',
      baseRef: 'main',
      headSha: 'sha-dev-10',
      headRef: 'dev',
    });
    assert.equal(blockedSnapshot.ciChecksPassed, false);
  });
});
