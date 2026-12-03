import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  InvalidFinalVerdictError,
  parseAndValidateFinalVerdict,
  VerdictIntegrityMismatchError,
} from '../../src/application/validation/final-verdict-validator.js';

describe('parseAndValidateFinalVerdict', () => {
  it('validates well-formed APPROVE, REQUEST_CHANGES, and ESCALATE_HUMAN verdicts', () => {
    const approve = parseAndValidateFinalVerdict(
      JSON.stringify({
        repository: 'SergioLopez000/android-book-tracker',
        pullNumber: 0,
        headSha: 'abc1234',
        decision: 'APPROVE',
        githubReviewEvent: 'APPROVE',
        shouldFailStatusCheck: false,
        riskLevel: 'LOW',
        reasons: ['Deterministic checks, blast radius policy, and AI review passed.'],
        summary: 'Ready for staging.',
        findings: [],
        linkedTicketNumbers: [17],
      }),
      {
        repository: 'SergioLopez000/android-book-tracker',
        headSha: 'abc1234',
        pullNumber: 0,
      }
    );

    assert.equal(approve.decision, 'APPROVE');
    assert.deepEqual(approve.linkedTicketNumbers, [17]);

    const requestChanges = parseAndValidateFinalVerdict({
      repository: 'SergioLopez000/android-book-tracker',
      pullNumber: 42,
      headSha: 'def5678',
      decision: 'REQUEST_CHANGES',
      githubReviewEvent: 'REQUEST_CHANGES',
      shouldFailStatusCheck: true,
      riskLevel: 'LOW',
      reasons: ['Missing unit tests.'],
      summary: 'Tests required.',
      findings: [
        {
          severity: 'BLOCKING',
          category: 'TEST_QUALITY',
          filePath: 'src/Book.kt',
          line: 10,
          message: 'Add assertions.',
        },
      ],
    });
    assert.equal(requestChanges.decision, 'REQUEST_CHANGES');

    const escalate = parseAndValidateFinalVerdict({
      repository: 'SergioLopez000/android-book-tracker',
      pullNumber: 0,
      headSha: 'ghi9012',
      decision: 'ESCALATE_HUMAN',
      githubReviewEvent: 'COMMENT',
      shouldFailStatusCheck: true,
      riskLevel: 'CRITICAL',
      reasons: ['Ticket #9 requires manual QA.'],
      summary: 'Code clean; awaiting manual TalkBack check.',
      findings: [],
      linkedTicketNumbers: [9],
    });
    assert.equal(escalate.decision, 'ESCALATE_HUMAN');
  });

  it('rejects tampered or inconsistent verdicts violating domain invariants', () => {
    assert.throws(
      () =>
        parseAndValidateFinalVerdict({
          repository: 'SergioLopez000/android-book-tracker',
          pullNumber: 10,
          headSha: 'sha1',
          decision: 'REQUEST_CHANGES',
          githubReviewEvent: 'APPROVE',
          shouldFailStatusCheck: true,
          riskLevel: 'LOW',
          reasons: ['Tampered'],
          summary: 'Tampered event',
          findings: [],
        }),
      InvalidFinalVerdictError
    );

    assert.throws(
      () =>
        parseAndValidateFinalVerdict({
          repository: 'SergioLopez000/android-book-tracker',
          pullNumber: 10,
          headSha: 'sha1',
          decision: 'APPROVE',
          githubReviewEvent: 'APPROVE',
          shouldFailStatusCheck: false,
          riskLevel: 'CRITICAL',
          reasons: ['Tampered'],
          summary: 'Critical risk cannot auto-approve',
          findings: [],
        }),
      InvalidFinalVerdictError
    );

    assert.throws(
      () =>
        parseAndValidateFinalVerdict({
          repository: 'SergioLopez000/android-book-tracker',
          pullNumber: 10,
          headSha: 'sha1',
          decision: 'APPROVE',
          githubReviewEvent: 'APPROVE',
          shouldFailStatusCheck: false,
          riskLevel: 'LOW',
          reasons: ['Tampered'],
          summary: 'Blocking finding present',
          findings: [
            {
              severity: 'BLOCKING',
              category: 'SECURITY',
              filePath: 'src/Auth.kt',
              message: 'Hardcoded secret.',
            },
          ],
        }),
      InvalidFinalVerdictError
    );
  });

  it('throws VerdictIntegrityMismatchError when repository or headSha differs from expected target', () => {
    const valid = {
      repository: 'SergioLopez000/android-book-tracker',
      pullNumber: 0,
      headSha: 'old-sha',
      decision: 'APPROVE',
      githubReviewEvent: 'APPROVE',
      shouldFailStatusCheck: false,
      riskLevel: 'LOW',
      reasons: ['OK'],
      summary: 'Clean.',
      findings: [],
    };

    assert.throws(
      () => parseAndValidateFinalVerdict(valid, { headSha: 'new-sha' }),
      VerdictIntegrityMismatchError
    );

    assert.throws(
      () => parseAndValidateFinalVerdict(valid, { repository: 'other/repo' }),
      VerdictIntegrityMismatchError
    );
  });
});
