import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { evaluateChange } from '../../src/application/use-cases/evaluate-change.use-case.js';
import type { PullRequestSnapshot } from '../../src/domain/models/pull-request-snapshot.js';
import type { AiReviewAssessment } from '../../src/domain/models/review-verdict.js';
import type { AiReviewerPort } from '../../src/domain/ports/ai-reviewer.port.js';
import type { CodeInspectorPort } from '../../src/domain/ports/code-inspector.port.js';

function createStubInspector(): CodeInspectorPort {
  return {
    async readFileSlice({ path }) {
      return { path, startLine: 1, endLine: 1, content: '' };
    },
    async searchSymbolReferences() {
      return [];
    },
    async listDirectory() {
      return [];
    },
  };
}

function createCleanAssessment(): AiReviewAssessment {
  return {
    recommendation: 'APPROVE',
    summary: 'Clean promotion matching acceptance criteria.',
    specCompliance: { satisfied: true, rationale: 'Matches spec.' },
    testQuality: { adequate: true, rationale: 'Real assertions present.' },
    findings: [],
  };
}

function createPromotionSnapshot(
  overrides: Partial<PullRequestSnapshot> = {}
): PullRequestSnapshot {
  return {
    repository: 'SergioLopez000/android-book-tracker',
    pullNumber: 0,
    headSha: 'sha-dev-123',
    baseRef: 'main',
    headRef: 'dev',
    authorLogin: 'SergioLopez000',
    title: 'Promotion main <- dev (sha-dev)',
    body: '- feat: add book filter',
    linkedTickets: [
      {
        number: 17,
        title: 'feat: search by title or author',
        body: 'User story...',
        labels: ['type:feature', 'test:unit'],
      },
    ],
    changedFiles: [
      {
        path: 'app/src/main/java/com/books/FilterBooks.kt',
        status: 'modified',
        additions: 15,
        deletions: 3,
      },
    ],
    ciChecksPassed: true,
    ...overrides,
  };
}

describe('evaluateChange', () => {
  it('short-circuits before calling AI reviewer when deterministic CI checks failed', async () => {
    let aiCalled = false;
    const aiReviewer: AiReviewerPort = {
      async evaluatePullRequest() {
        aiCalled = true;
        return createCleanAssessment();
      },
    };

    const verdict = await evaluateChange({
      snapshot: createPromotionSnapshot({ ciChecksPassed: false }),
      inspector: createStubInspector(),
      aiReviewer,
    });

    assert.equal(aiCalled, false);
    assert.equal(verdict.decision, 'REQUEST_CHANGES');
    assert.equal(verdict.githubReviewEvent, 'REQUEST_CHANGES');
    assert.equal(verdict.shouldFailStatusCheck, true);
    assert.deepEqual(verdict.linkedTicketNumbers, [17]);
  });

  it('approves a clean green dev -> main promotion without manual QA requirement', async () => {
    const aiReviewer: AiReviewerPort = {
      async evaluatePullRequest() {
        return createCleanAssessment();
      },
    };

    const verdict = await evaluateChange({
      snapshot: createPromotionSnapshot(),
      inspector: createStubInspector(),
      aiReviewer,
    });

    assert.equal(verdict.decision, 'APPROVE');
    assert.equal(verdict.githubReviewEvent, 'APPROVE');
    assert.equal(verdict.shouldFailStatusCheck, false);
    assert.deepEqual(verdict.linkedTicketNumbers, [17]);
  });

  it('escalates to human when ticket has test:manual without manual verification even if AI approves', async () => {
    const aiReviewer: AiReviewerPort = {
      async evaluatePullRequest() {
        return createCleanAssessment();
      },
    };

    const verdict = await evaluateChange({
      snapshot: createPromotionSnapshot({
        linkedTickets: [
          {
            number: 9,
            title: 'feat: rating scale 1-10',
            body: 'Requires TalkBack check.',
            labels: ['type:feature', 'test:unit', 'test:manual'],
            hasManualVerificationComment: false,
          },
        ],
      }),
      inspector: createStubInspector(),
      aiReviewer,
    });

    assert.equal(verdict.decision, 'ESCALATE_HUMAN');
    assert.equal(verdict.githubReviewEvent, 'COMMENT');
    assert.equal(verdict.shouldFailStatusCheck, true);
    assert.equal(verdict.riskLevel, 'CRITICAL');
    assert.deepEqual(verdict.linkedTicketNumbers, [9]);
  });
});
