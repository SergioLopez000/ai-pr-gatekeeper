import type { BlastRadiusConfig } from '../domain/policies/blast-radius-policy.js';

const UNLIMITED = 'unlimited';

/**
 * Reads optional overrides for the deterministic auto-approval size budget.
 *
 * - `GATEKEEPER_MAX_AUTO_APPROVE_FILES` and `GATEKEEPER_MAX_AUTO_APPROVE_LINES`
 *   accept a positive integer, or `unlimited` to switch that limit off.
 * - Absent or blank variables keep the default budget (15 files / 400 lines).
 *
 * Only the size rule is affected: path-based rules (security, CI, contracts,
 * dependencies) still escalate as before.
 */
export function parseBlastRadiusConfigFromEnv(
  env: Readonly<Record<string, string | undefined>>
): Partial<BlastRadiusConfig> {
  const files = parseLimit(env.GATEKEEPER_MAX_AUTO_APPROVE_FILES, 'GATEKEEPER_MAX_AUTO_APPROVE_FILES');
  const lines = parseLimit(env.GATEKEEPER_MAX_AUTO_APPROVE_LINES, 'GATEKEEPER_MAX_AUTO_APPROVE_LINES');
  return {
    ...(files !== undefined ? { maxAutoApproveFiles: files } : {}),
    ...(lines !== undefined ? { maxAutoApproveChangedLines: lines } : {}),
  };
}

function parseLimit(raw: string | undefined, name: string): number | undefined {
  const value = raw?.trim();
  if (!value) {
    return undefined;
  }
  if (value.toLowerCase() === UNLIMITED) {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer or "${UNLIMITED}", received: ${raw}`);
  }
  return parsed;
}
