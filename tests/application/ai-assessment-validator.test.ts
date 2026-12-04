import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  InvalidAiAssessmentError,
  parseAndValidateAiAssessment,
} from '../../src/application/validation/ai-assessment-validator.js';

describe('parseAndValidateAiAssessment', () => {
  it('validates direct JSON assessment payloads including fenced markdown blocks', () => {
    const raw = [
      '```json',
      JSON.stringify({
        recommendation: 'APPROVE',
        summary: 'All acceptance criteria and unit tests are satisfied.',
        specCompliance: {
          satisfied: true,
          rationale: 'Matches OpenSpec book-library rules.',
        },
        testQuality: {
          adequate: true,
          rationale: 'Unit tests assert domain invariants without mock tautologies.',
        },
        findings: [
          {
            severity: 'NIT',
            category: 'ARCHITECTURE',
            filePath: 'src/Book.kt',
            line: 12,
            message: 'Consider extracting mapper helper.',
          },
        ],
      }),
      '```',
    ].join('\n');

    const result = parseAndValidateAiAssessment(raw);

    assert.equal(result.recommendation, 'APPROVE');
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0]?.line, 12);
  });

  it('unwraps agy --output-format json response envelopes', () => {
    const envelope = JSON.stringify({
      conversation_id: 'conv-123',
      status: 'success',
      response: JSON.stringify({
        recommendation: 'REQUEST_CHANGES',
        summary: 'Missing migration test.',
        specCompliance: {
          satisfied: false,
          rationale: 'Migration v1 -> v2 test absent.',
        },
        testQuality: {
          adequate: false,
          rationale: 'No MigrationTestHelper coverage.',
        },
        findings: [
          {
            severity: 'BLOCKING',
            category: 'TEST_QUALITY',
            filePath: 'app/src/androidTest/MigrationTest.kt',
            message: 'Required Room migration test is missing.',
          },
        ],
      }),
    });

    const result = parseAndValidateAiAssessment(envelope);

    assert.equal(result.recommendation, 'REQUEST_CHANGES');
    assert.equal(result.specCompliance.satisfied, false);
    assert.equal(result.findings[0]?.severity, 'BLOCKING');
  });

  it('unwraps agy --output-format json --json-schema structured_output envelopes', () => {
    const envelope = JSON.stringify({
      conversation_id: 'conv-structured-1',
      status: 'SUCCESS',
      response: 'ignored fallback text',
      structured_output: {
        recommendation: 'APPROVE',
        summary: 'All acceptance criteria and unit tests verified.',
        specCompliance: {
          satisfied: true,
          rationale: 'OpenSpec contract satisfied.',
        },
        testQuality: {
          adequate: true,
          rationale: 'Meaningful assertions verified.',
        },
        findings: [],
      },
    });

    const result = parseAndValidateAiAssessment(envelope);

    assert.equal(result.recommendation, 'APPROVE');
    assert.equal(result.specCompliance.satisfied, true);
    assert.equal(result.testQuality.adequate, true);
    assert.deepEqual(result.findings, []);
  });

  it('rejects error envelopes, invalid enums, and missing required fields', () => {
    assert.throws(
      () =>
        parseAndValidateAiAssessment(
          JSON.stringify({
            status: 'SUCCESS',
            response: '',
            denied_actions: [{ action: 'command', display_name: 'Bash' }],
          })
        ),
      /denied in headless mode: Bash/
    );

    assert.throws(
      () =>
        parseAndValidateAiAssessment(
          JSON.stringify({
            status: 'error',
            error: 'Model timeout',
          })
        ),
      InvalidAiAssessmentError
    );

    assert.throws(
      () =>
        parseAndValidateAiAssessment(
          JSON.stringify({
            recommendation: 'MERGE_IT',
            summary: 'Invalid enum.',
            specCompliance: { satisfied: true, rationale: 'ok' },
            testQuality: { adequate: true, rationale: 'ok' },
            findings: [],
          })
        ),
      InvalidAiAssessmentError
    );

    assert.throws(
      () =>
        parseAndValidateAiAssessment(
          JSON.stringify({
            recommendation: 'APPROVE',
            summary: 'Missing findings field.',
            specCompliance: { satisfied: true, rationale: 'ok' },
            testQuality: { adequate: true, rationale: 'ok' },
          })
        ),
      InvalidAiAssessmentError
    );
  });
});
