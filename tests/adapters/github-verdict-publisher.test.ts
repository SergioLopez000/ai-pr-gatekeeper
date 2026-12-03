import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  StalePullRequestHeadError,
  type HttpFetchFn,
  type HttpResponseLike,
} from '../../src/adapters/github/github-pr-context.adapter.js';
import { GitHubVerdictPublisherAdapter } from '../../src/adapters/github/github-verdict-publisher.adapter.js';
import { buildVerdictIdempotencyMarker } from '../../src/application/formatting/verdict-markdown-formatter.js';
import type { FinalReviewVerdict } from '../../src/domain/models/review-verdict.js';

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

describe('GitHubVerdictPublisherAdapter', () => {
  it('verifies live PR head SHA and submits commit-bound review with redacted Markdown', async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    const fetchFn: HttpFetchFn = async (url, init) => {
      calls.push({
        url,
        method: init?.method ?? 'GET',
        ...(init?.body !== undefined ? { body: init.body } : {}),
      });

      if (url.endsWith('/repos/acme/app/pulls/42') && init?.method === 'GET') {
        return jsonResponse({ head: { sha: 'sha-42' } });
      }
      if (url.endsWith('/repos/acme/app/pulls/42/reviews') && init?.method === 'POST') {
        return jsonResponse({ id: 999 }, 200);
      }
      return jsonResponse({}, 404);
    };

    const publisher = new GitHubVerdictPublisherAdapter({
      token: 'ghs_publisher_token',
      fetchFn,
    });

    const verdict: FinalReviewVerdict = {
      repository: 'acme/app',
      pullNumber: 42,
      headSha: 'sha-42',
      decision: 'APPROVE',
      githubReviewEvent: 'APPROVE',
      shouldFailStatusCheck: false,
      riskLevel: 'LOW',
      reasons: ['All checks green.'],
      summary: 'Looks good (no leak ghp_123456789012345678901234567890123456).',
      findings: [],
    };

    await publisher.publishVerdict(verdict);

    assert.equal(calls.length, 2);
    assert.equal(calls[1]?.method, 'POST');
    const submitted = JSON.parse(calls[1]?.body ?? '{}') as {
      commit_id: string;
      event: string;
      body: string;
    };
    assert.equal(submitted.commit_id, 'sha-42');
    assert.equal(submitted.event, 'APPROVE');
    assert.equal(submitted.body.includes('ghp_1234567890'), false);
    assert.ok(submitted.body.includes('[REDACTED_SECRET]'));
  });

  it('aborts with StalePullRequestHeadError when PR head SHA changed before publishing', async () => {
    let postAttempted = false;
    const fetchFn: HttpFetchFn = async (url, init) => {
      if (url.endsWith('/pulls/42') && init?.method === 'GET') {
        return jsonResponse({ head: { sha: 'newer-sha' } });
      }
      if (init?.method === 'POST') {
        postAttempted = true;
      }
      return jsonResponse({}, 404);
    };

    const publisher = new GitHubVerdictPublisherAdapter({
      token: 'ghs_publisher_token',
      fetchFn,
    });

    await assert.rejects(
      () =>
        publisher.publishVerdict({
          repository: 'acme/app',
          pullNumber: 42,
          headSha: 'stale-sha',
          decision: 'APPROVE',
          githubReviewEvent: 'APPROVE',
          shouldFailStatusCheck: false,
          riskLevel: 'LOW',
          reasons: ['OK'],
          summary: 'Clean.',
          findings: [],
        }),
      StalePullRequestHeadError
    );
    assert.equal(postAttempted, false);
  });

  it('posts idempotent QA reports to linked issues in branch promotion mode', async () => {
    const verdict: FinalReviewVerdict = {
      repository: 'SergioLopez000/android-book-tracker',
      pullNumber: 0,
      headSha: 'sha-dev-9',
      decision: 'REQUEST_CHANGES',
      githubReviewEvent: 'REQUEST_CHANGES',
      shouldFailStatusCheck: true,
      riskLevel: 'LOW',
      reasons: ['Missing unit test assertions.'],
      summary: 'Blocked promotion to staging.',
      findings: [
        {
          severity: 'BLOCKING',
          category: 'TEST_QUALITY',
          filePath: 'app/src/test/RatingTest.kt',
          line: 18,
          message: 'Add boundary assertion for 10.',
        },
      ],
      linkedTicketNumbers: [9, 12],
    };

    const marker = buildVerdictIdempotencyMarker(verdict);
    const postedBodies: { url: string; body: string }[] = [];

    const fetchFn: HttpFetchFn = async (url, init) => {
      if (url.includes('/issues/9/comments') && init?.method === 'GET') {
        return jsonResponse([]);
      }
      if (url.includes('/issues/12/comments') && init?.method === 'GET') {
        return jsonResponse([{ body: `${marker}\nAlready posted earlier.` }]);
      }
      if (url.endsWith('/issues/9/comments') && init?.method === 'POST') {
        postedBodies.push({ url, body: init.body ?? '' });
        return jsonResponse({ id: 1 }, 201);
      }
      if (url.endsWith('/issues/12/comments') && init?.method === 'POST') {
        postedBodies.push({ url, body: init.body ?? '' });
        return jsonResponse({ id: 2 }, 201);
      }
      return jsonResponse({}, 404);
    };

    const publisher = new GitHubVerdictPublisherAdapter({
      token: 'ghs_publisher_token',
      fetchFn,
    });

    await publisher.publishVerdict(verdict);

    assert.equal(postedBodies.length, 1);
    assert.ok(postedBodies[0]?.url.endsWith('/issues/9/comments'));
    const payload = JSON.parse(postedBodies[0]?.body ?? '{}') as { body: string };
    assert.ok(payload.body.includes(marker));
    assert.ok(payload.body.includes('CHANGES REQUESTED'));
  });
});
