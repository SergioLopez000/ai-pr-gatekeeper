import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  resolveFinalVerdict,
  type AiReviewAssessment,
  type BlastRadiusAssessment,
  type PullRequestSnapshot,
} from '../../src/domain/index.js';

function createSnapshot(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    repository: 'acme/billing-service',
    pullNumber: 101,
    headSha: 'deadbeef1234',
    baseRef: 'main',
    headRef: 'feat/tax-rounding',
    authorLogin: 'coding-bot[bot]',
    title: 'Apply half-even tax rounding',
    body: 'Implements issue #77',
    changedFiles: [
      {
        path: 'src/tax/round.ts',
        status: 'modified',
        additions: 10,
        deletions: 4,
      },
    ],
    ciChecksPassed: true,
    ...overrides,
  };
}

function createLowBlastRadius(): BlastRadiusAssessment {
  return {
    riskLevel: 'LOW',
    requiresHumanApproval: false,
    reasons: [],
  };
}

function createCriticalBlastRadius(): BlastRadiusAssessment {
  return {
    riskLevel: 'CRITICAL',
    requiresHumanApproval: true,
    reasons: [
      {
        code: 'SECURITY_SENSITIVE_PATH',
        message: 'Changes touch authentication, authorization, cryptography, or secret configuration.',
        matchedPaths: ['src/auth/jwt.ts'],
      },
    ],
  };
}

function createCleanAiAssessment(
  overrides: Partial<AiReviewAssessment> = {}
): AiReviewAssessment {
  return {
    recommendation: 'APPROVE',
    summary: 'Implementation matches the specification with meaningful unit tests.',
    specCompliance: {
      satisfied: true,
      rationale: 'All acceptance criteria covered.',
    },
    testQuality: {
      adequate: true,
      rationale: 'Tests verify boundary cases without tautological mocks.',
    },
    findings: [],
    ...overrides,
  };
}

describe('resolveFinalVerdict', () => {
  it('approves clean low-risk PRs with green CI and preserves exact headSha', () => {
    const verdict = resolveFinalVerdict({
      snapshot: createSnapshot(),
      blastRadius: createLowBlastRadius(),
      aiAssessment: createCleanAiAssessment(),
    });

    assert.equal(verdict.decision, 'APPROVE');
    assert.equal(verdict.githubReviewEvent, 'APPROVE');
    assert.equal(verdict.shouldFailStatusCheck, false);
    assert.equal(verdict.headSha, 'deadbeef1234');
    assert.equal(verdict.riskLevel, 'LOW');
  });

  it('overrides an AI APPROVE recommendation when blocking findings, spec mismatch, or weak tests exist', () => {
    const withBlockingFinding = resolveFinalVerdict({
      snapshot: createSnapshot(),
      blastRadius: createLowBlastRadius(),
      aiAssessment: createCleanAiAssessment({
        recommendation: 'APPROVE',
        findings: [
          {
            severity: 'BLOCKING',
            category: 'BUG',
            filePath: 'src/tax/round.ts',
            line: 14,
            message: 'Negative amounts are rounded upward instead of toward zero.',
          },
        ],
      }),
    });

    assert.equal(withBlockingFinding.decision, 'REQUEST_CHANGES');
    assert.equal(withBlockingFinding.githubReviewEvent, 'REQUEST_CHANGES');
    assert.equal(withBlockingFinding.shouldFailStatusCheck, true);

    const withSpecMismatch = resolveFinalVerdict({
      snapshot: createSnapshot(),
      blastRadius: createLowBlastRadius(),
      aiAssessment: createCleanAiAssessment({
        recommendation: 'APPROVE',
        specCompliance: {
          satisfied: false,
          rationale: 'Missing EUR currency handling required by ticket.',
        },
      }),
    });

    assert.equal(withSpecMismatch.decision, 'REQUEST_CHANGES');
    assert.equal(withSpecMismatch.shouldFailStatusCheck, true);

    const withWeakTests = resolveFinalVerdict({
      snapshot: createSnapshot(),
      blastRadius: createLowBlastRadius(),
      aiAssessment: createCleanAiAssessment({
        recommendation: 'APPROVE',
        testQuality: {
          adequate: false,
          rationale: 'Tests only assert mocked return values.',
        },
      }),
    });

    assert.equal(withWeakTests.decision, 'REQUEST_CHANGES');
    assert.equal(withWeakTests.shouldFailStatusCheck, true);
  });

  it('rejects immediately when deterministic CI checks failed regardless of AI recommendation', () => {
    const verdict = resolveFinalVerdict({
      snapshot: createSnapshot({ ciChecksPassed: false }),
      blastRadius: createLowBlastRadius(),
      aiAssessment: createCleanAiAssessment({ recommendation: 'APPROVE' }),
    });

    assert.equal(verdict.decision, 'REQUEST_CHANGES');
    assert.equal(verdict.githubReviewEvent, 'REQUEST_CHANGES');
    assert.equal(verdict.shouldFailStatusCheck, true);
    assert.match(verdict.reasons[0] ?? '', /CI checks/i);
  });

  it('bounces critical blast-radius PRs back with REQUEST_CHANGES before escalating to humans when blocking defects exist', () => {
    const verdict = resolveFinalVerdict({
      snapshot: createSnapshot(),
      blastRadius: createCriticalBlastRadius(),
      aiAssessment: createCleanAiAssessment({
        recommendation: 'APPROVE',
        findings: [
          {
            severity: 'BLOCKING',
            category: 'SECURITY',
            filePath: 'src/auth/jwt.ts',
            line: 22,
            message: 'Token signature algorithm is not pinned.',
          },
        ],
      }),
    });

    assert.equal(verdict.decision, 'REQUEST_CHANGES');
    assert.equal(verdict.githubReviewEvent, 'REQUEST_CHANGES');
    assert.equal(verdict.shouldFailStatusCheck, true);
  });

  it('escalates clean critical blast-radius PRs to human review while blocking merge via status check', () => {
    const verdict = resolveFinalVerdict({
      snapshot: createSnapshot(),
      blastRadius: createCriticalBlastRadius(),
      aiAssessment: createCleanAiAssessment(),
    });

    assert.equal(verdict.decision, 'ESCALATE_HUMAN');
    assert.equal(verdict.githubReviewEvent, 'COMMENT');
    assert.equal(verdict.shouldFailStatusCheck, true);
    assert.equal(verdict.riskLevel, 'CRITICAL');
  });
});
