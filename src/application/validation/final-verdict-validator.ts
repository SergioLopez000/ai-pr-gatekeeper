import type {
  FinalReviewVerdict,
  GatekeeperDecision,
  GitHubReviewEvent,
  ReviewCategory,
  ReviewFinding,
  ReviewSeverity,
} from '../../domain/models/review-verdict.js';
import type { RiskLevel } from '../../domain/policies/blast-radius-policy.js';

/**
 * Error thrown when a serialized `FinalReviewVerdict` artifact is malformed
 * or violates domain consistency invariants.
 */
export class InvalidFinalVerdictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidFinalVerdictError';
  }
}

/**
 * Error thrown when a validated verdict does not match the expected repository,
 * commit SHA, or pull request number of the isolated publishing step.
 */
export class VerdictIntegrityMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VerdictIntegrityMismatchError';
  }
}

/**
 * Expected target coordinates checked by the isolated publishing step.
 */
export interface ExpectedVerdictTarget {
  readonly repository?: string;
  readonly headSha?: string;
  readonly pullNumber?: number;
}

const REPO_NAME_REGEX = /^[^/\s]+\/[^/\s]+$/;
const VALID_DECISIONS = new Set<GatekeeperDecision>([
  'APPROVE',
  'REQUEST_CHANGES',
  'ESCALATE_HUMAN',
]);
const VALID_GITHUB_EVENTS = new Set<GitHubReviewEvent>([
  'APPROVE',
  'REQUEST_CHANGES',
  'COMMENT',
]);
const VALID_RISK_LEVELS = new Set<RiskLevel>(['LOW', 'MEDIUM', 'CRITICAL']);
const VALID_SEVERITIES = new Set<ReviewSeverity>(['BLOCKING', 'WARNING', 'NIT']);
const VALID_CATEGORIES = new Set<ReviewCategory>([
  'BUG',
  'SECURITY',
  'ARCHITECTURE',
  'SPEC_MISMATCH',
  'TEST_QUALITY',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InvalidFinalVerdictError(`Field "${fieldName}" must be a non-empty string.`);
  }
  return value.trim();
}

function validateFinding(raw: unknown, index: number): ReviewFinding {
  if (!isRecord(raw)) {
    throw new InvalidFinalVerdictError(`findings[${index}] must be an object.`);
  }

  const severity = raw.severity;
  if (typeof severity !== 'string' || !VALID_SEVERITIES.has(severity as ReviewSeverity)) {
    throw new InvalidFinalVerdictError(
      `findings[${index}].severity has invalid value: ${String(severity)}`
    );
  }

  const category = raw.category;
  if (typeof category !== 'string' || !VALID_CATEGORIES.has(category as ReviewCategory)) {
    throw new InvalidFinalVerdictError(
      `findings[${index}].category has invalid value: ${String(category)}`
    );
  }

  const filePath = assertNonEmptyString(raw.filePath, `findings[${index}].filePath`);
  const message = assertNonEmptyString(raw.message, `findings[${index}].message`);

  let line: number | undefined;
  if (raw.line !== undefined && raw.line !== null) {
    if (typeof raw.line !== 'number' || !Number.isInteger(raw.line) || raw.line < 1) {
      throw new InvalidFinalVerdictError(
        `findings[${index}].line must be a positive integer when provided.`
      );
    }
    line = raw.line;
  }

  return {
    severity: severity as ReviewSeverity,
    category: category as ReviewCategory,
    filePath,
    ...(line !== undefined ? { line } : {}),
    message,
  };
}

/**
 * Parses, validates, and verifies domain invariants on a serialized `FinalReviewVerdict`
 * passed across process/step boundaries.
 */
export function parseAndValidateFinalVerdict(
  raw: string | unknown,
  expected?: ExpectedVerdictTarget
): FinalReviewVerdict {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      throw new InvalidFinalVerdictError('Verdict JSON payload is empty.');
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new InvalidFinalVerdictError(`Verdict payload is not valid JSON: ${detail}`);
    }
  }

  if (!isRecord(parsed)) {
    throw new InvalidFinalVerdictError('Verdict payload must be a JSON object.');
  }

  const repository = assertNonEmptyString(parsed.repository, 'repository');
  if (!REPO_NAME_REGEX.test(repository)) {
    throw new InvalidFinalVerdictError(
      `Field "repository" must match owner/name: ${repository}`
    );
  }

  if (
    typeof parsed.pullNumber !== 'number' ||
    !Number.isInteger(parsed.pullNumber) ||
    parsed.pullNumber < 0
  ) {
    throw new InvalidFinalVerdictError('Field "pullNumber" must be an integer >= 0.');
  }

  const headSha = assertNonEmptyString(parsed.headSha, 'headSha');

  const decision = parsed.decision;
  if (typeof decision !== 'string' || !VALID_DECISIONS.has(decision as GatekeeperDecision)) {
    throw new InvalidFinalVerdictError(`Invalid decision value: ${String(decision)}`);
  }

  const githubReviewEvent = parsed.githubReviewEvent;
  if (
    typeof githubReviewEvent !== 'string' ||
    !VALID_GITHUB_EVENTS.has(githubReviewEvent as GitHubReviewEvent)
  ) {
    throw new InvalidFinalVerdictError(
      `Invalid githubReviewEvent value: ${String(githubReviewEvent)}`
    );
  }

  if (typeof parsed.shouldFailStatusCheck !== 'boolean') {
    throw new InvalidFinalVerdictError('Field "shouldFailStatusCheck" must be a boolean.');
  }

  const riskLevel = parsed.riskLevel;
  if (typeof riskLevel !== 'string' || !VALID_RISK_LEVELS.has(riskLevel as RiskLevel)) {
    throw new InvalidFinalVerdictError(`Invalid riskLevel value: ${String(riskLevel)}`);
  }

  if (!Array.isArray(parsed.reasons)) {
    throw new InvalidFinalVerdictError('Field "reasons" must be an array.');
  }
  const reasons = parsed.reasons.map((reason, index) =>
    assertNonEmptyString(reason, `reasons[${index}]`)
  );

  const summary = assertNonEmptyString(parsed.summary, 'summary');

  if (!Array.isArray(parsed.findings)) {
    throw new InvalidFinalVerdictError('Field "findings" must be an array.');
  }
  const findings = parsed.findings.map((finding, index) => validateFinding(finding, index));

  let linkedTicketNumbers: readonly number[] | undefined;
  if (parsed.linkedTicketNumbers !== undefined) {
    if (!Array.isArray(parsed.linkedTicketNumbers)) {
      throw new InvalidFinalVerdictError(
        'Field "linkedTicketNumbers" must be an array when provided.'
      );
    }
    linkedTicketNumbers = parsed.linkedTicketNumbers.map((num, index) => {
      if (typeof num !== 'number' || !Number.isInteger(num) || num <= 0) {
        throw new InvalidFinalVerdictError(
          `linkedTicketNumbers[${index}] must be a positive integer.`
        );
      }
      return num;
    });
  }

  // Enforce deterministic domain consistency invariants to block tampered artifacts.
  if (decision === 'APPROVE') {
    if (githubReviewEvent !== 'APPROVE' || parsed.shouldFailStatusCheck !== false) {
      throw new InvalidFinalVerdictError(
        'Inconsistent APPROVE verdict: githubReviewEvent must be APPROVE and shouldFailStatusCheck must be false.'
      );
    }
    if (riskLevel === 'CRITICAL') {
      throw new InvalidFinalVerdictError(
        'Inconsistent APPROVE verdict: CRITICAL riskLevel cannot be auto-approved.'
      );
    }
    if (findings.some((finding) => finding.severity === 'BLOCKING')) {
      throw new InvalidFinalVerdictError(
        'Inconsistent APPROVE verdict: verdict contains BLOCKING findings.'
      );
    }
  } else if (decision === 'REQUEST_CHANGES') {
    if (githubReviewEvent !== 'REQUEST_CHANGES' || parsed.shouldFailStatusCheck !== true) {
      throw new InvalidFinalVerdictError(
        'Inconsistent REQUEST_CHANGES verdict: githubReviewEvent must be REQUEST_CHANGES and shouldFailStatusCheck must be true.'
      );
    }
  } else if (decision === 'ESCALATE_HUMAN') {
    if (githubReviewEvent !== 'COMMENT' || parsed.shouldFailStatusCheck !== true) {
      throw new InvalidFinalVerdictError(
        'Inconsistent ESCALATE_HUMAN verdict: githubReviewEvent must be COMMENT and shouldFailStatusCheck must be true.'
      );
    }
  }

  if (expected) {
    if (expected.repository !== undefined && expected.repository !== repository) {
      throw new VerdictIntegrityMismatchError(
        `Verdict repository mismatch: expected ${expected.repository}, got ${repository}.`
      );
    }
    if (expected.headSha !== undefined && expected.headSha !== headSha) {
      throw new VerdictIntegrityMismatchError(
        `Verdict headSha mismatch: expected ${expected.headSha}, got ${headSha}.`
      );
    }
    if (expected.pullNumber !== undefined && expected.pullNumber !== parsed.pullNumber) {
      throw new VerdictIntegrityMismatchError(
        `Verdict pullNumber mismatch: expected ${expected.pullNumber}, got ${parsed.pullNumber}.`
      );
    }
  }

  return {
    repository,
    pullNumber: parsed.pullNumber,
    headSha,
    decision: decision as GatekeeperDecision,
    githubReviewEvent: githubReviewEvent as GitHubReviewEvent,
    shouldFailStatusCheck: parsed.shouldFailStatusCheck,
    riskLevel: riskLevel as RiskLevel,
    reasons,
    summary,
    findings,
    ...(linkedTicketNumbers && linkedTicketNumbers.length > 0
      ? { linkedTicketNumbers }
      : {}),
  };
}
