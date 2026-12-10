import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { parseBlastRadiusConfigFromEnv } from '../../src/cli/blast-radius-env.js';

describe('parseBlastRadiusConfigFromEnv', () => {
  it('returns no overrides when the variables are absent or blank, keeping the default budget', () => {
    assert.deepEqual(parseBlastRadiusConfigFromEnv({}), {});
    assert.deepEqual(
      parseBlastRadiusConfigFromEnv({
        GATEKEEPER_MAX_AUTO_APPROVE_FILES: '  ',
        GATEKEEPER_MAX_AUTO_APPROVE_LINES: '',
      }),
      {}
    );
  });

  it('reads positive integer limits', () => {
    assert.deepEqual(
      parseBlastRadiusConfigFromEnv({
        GATEKEEPER_MAX_AUTO_APPROVE_FILES: '40',
        GATEKEEPER_MAX_AUTO_APPROVE_LINES: ' 2000 ',
      }),
      { maxAutoApproveFiles: 40, maxAutoApproveChangedLines: 2000 }
    );
  });

  it('maps "unlimited" (any case) to no limit, which disables the size rule', () => {
    assert.deepEqual(
      parseBlastRadiusConfigFromEnv({
        GATEKEEPER_MAX_AUTO_APPROVE_FILES: 'unlimited',
        GATEKEEPER_MAX_AUTO_APPROVE_LINES: 'UNLIMITED',
      }),
      {
        maxAutoApproveFiles: Number.POSITIVE_INFINITY,
        maxAutoApproveChangedLines: Number.POSITIVE_INFINITY,
      }
    );
  });

  it('rejects zero, negative, fractional and non-numeric values naming the variable', () => {
    for (const raw of ['0', '-5', '1.5', 'abc', 'Infinity']) {
      assert.throws(
        () => parseBlastRadiusConfigFromEnv({ GATEKEEPER_MAX_AUTO_APPROVE_LINES: raw }),
        new RegExp(`GATEKEEPER_MAX_AUTO_APPROVE_LINES must be a positive integer or "unlimited", received: ${raw.replace('.', '\\.')}`)
      );
    }
    assert.throws(
      () => parseBlastRadiusConfigFromEnv({ GATEKEEPER_MAX_AUTO_APPROVE_FILES: 'x' }),
      /GATEKEEPER_MAX_AUTO_APPROVE_FILES must be a positive integer or "unlimited", received: x/
    );
  });
});
