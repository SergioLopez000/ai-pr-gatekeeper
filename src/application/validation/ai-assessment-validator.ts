import type {
  AiRecommendation,
  AiReviewAssessment,
  ReviewCategory,
  ReviewFinding,
  ReviewSeverity,
} from '../../domain/models/review-verdict.js';

/**
 * Error thrown when an AI reviewer returns malformed JSON or violates
 * the strict `AiReviewAssessment` contract.
 */
export class InvalidAiAssessmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAiAssessmentError';
  }
}

const VALID_RECOMMENDATIONS = new Set<AiRecommendation>([
  'APPROVE',
  'REQUEST_CHANGES',
  'ESCALATE_HUMAN',
]);

const VALID_SEVERITIES = new Set<ReviewSeverity>(['BLOCKING', 'WARNING', 'NIT']);

const VALID_CATEGORIES = new Set<ReviewCategory>([
  'BUG',
  'SECURITY',
  'ARCHITECTURE',
  'SPEC_MISMATCH',
  'TEST_QUALITY',
]);

/**
 * Strict JSON Schema passed to `agy --json-schema` to constrain model output.
 */
export const AI_REVIEW_ASSESSMENT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['recommendation', 'summary', 'specCompliance', 'testQuality', 'findings'],
  properties: {
    recommendation: {
      type: 'string',
      enum: ['APPROVE', 'REQUEST_CHANGES', 'ESCALATE_HUMAN'],
    },
    summary: {
      type: 'string',
      minLength: 1,
    },
    specCompliance: {
      type: 'object',
      additionalProperties: false,
      required: ['satisfied', 'rationale'],
      properties: {
        satisfied: { type: 'boolean' },
        rationale: { type: 'string', minLength: 1 },
      },
    },
    testQuality: {
      type: 'object',
      additionalProperties: false,
      required: ['adequate', 'rationale'],
      properties: {
        adequate: { type: 'boolean' },
        rationale: { type: 'string', minLength: 1 },
      },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'category', 'filePath', 'message'],
        properties: {
          severity: {
            type: 'string',
            enum: ['BLOCKING', 'WARNING', 'NIT'],
          },
          category: {
            type: 'string',
            enum: ['BUG', 'SECURITY', 'ARCHITECTURE', 'SPEC_MISMATCH', 'TEST_QUALITY'],
          },
          filePath: { type: 'string', minLength: 1 },
          line: { type: 'integer', minimum: 1 },
          message: { type: 'string', minLength: 1 },
        },
      },
    },
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonString(raw: string): unknown {
  const trimmed = raw.trim();
  const fenceMatch = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const candidate = fenceMatch?.[1] !== undefined ? fenceMatch[1].trim() : trimmed;

  if (candidate.length === 0) {
    throw new InvalidAiAssessmentError('AI reviewer output is empty.');
  }

  try {
    return JSON.parse(candidate);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new InvalidAiAssessmentError(`AI reviewer output is not valid JSON: ${detail}`);
  }
}

function unwrapAgyEnvelope(parsed: unknown): unknown {
  if (!isRecord(parsed)) {
    return parsed;
  }

  if ('recommendation' in parsed) {
    return parsed;
  }

  if (typeof parsed.status === 'string' && parsed.status.toLowerCase() === 'error') {
    const errorMessage =
      typeof parsed.error === 'string' && parsed.error.trim().length > 0
        ? parsed.error
        : 'CLI returned error status.';
    throw new InvalidAiAssessmentError(`AI CLI envelope reported error: ${errorMessage}`);
  }

  if (
    'structured_output' in parsed &&
    parsed.structured_output !== undefined &&
    parsed.structured_output !== null
  ) {
    const structured = parsed.structured_output;
    if (isRecord(structured)) {
      return structured;
    }
    if (typeof structured === 'string') {
      return parseJsonString(structured);
    }
    throw new InvalidAiAssessmentError(
      'CLI envelope "structured_output" field must be a JSON object or string.'
    );
  }

  if (
    Array.isArray(parsed.denied_actions) &&
    parsed.denied_actions.length > 0 &&
    (typeof parsed.response !== 'string' || parsed.response.trim().length === 0)
  ) {
    const actions = parsed.denied_actions
      .map((item) =>
        isRecord(item) && typeof item.display_name === 'string'
          ? item.display_name
          : isRecord(item) && typeof item.action === 'string'
            ? item.action
            : 'unknown'
      )
      .join(', ');
    throw new InvalidAiAssessmentError(
      `AI CLI produced no output because tool action(s) were denied in headless mode: ${actions}`
    );
  }

  if ('response' in parsed) {
    const inner = parsed.response;
    if (typeof inner === 'string') {
      return parseJsonString(inner);
    }
    if (isRecord(inner)) {
      return inner;
    }
    throw new InvalidAiAssessmentError('CLI envelope "response" field must be a JSON string or object.');
  }

  return parsed;
}

function assertNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new InvalidAiAssessmentError(`Field "${fieldName}" must be a non-empty string.`);
  }
  return value.trim();
}

function validateFinding(raw: unknown, index: number): ReviewFinding {
  if (!isRecord(raw)) {
    throw new InvalidAiAssessmentError(`findings[${index}] must be an object.`);
  }

  const severity = raw.severity;
  if (typeof severity !== 'string' || !VALID_SEVERITIES.has(severity as ReviewSeverity)) {
    throw new InvalidAiAssessmentError(
      `findings[${index}].severity has invalid value: ${String(severity)}`
    );
  }

  const category = raw.category;
  if (typeof category !== 'string' || !VALID_CATEGORIES.has(category as ReviewCategory)) {
    throw new InvalidAiAssessmentError(
      `findings[${index}].category has invalid value: ${String(category)}`
    );
  }

  const filePath = assertNonEmptyString(raw.filePath, `findings[${index}].filePath`);
  const message = assertNonEmptyString(raw.message, `findings[${index}].message`);

  let line: number | undefined;
  if (raw.line !== undefined && raw.line !== null) {
    if (typeof raw.line !== 'number' || !Number.isInteger(raw.line) || raw.line < 1) {
      throw new InvalidAiAssessmentError(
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
 * Parses and strictly validates raw output from an AI reviewer or `agy --output-format json`
 * envelope into an immutable `AiReviewAssessment`.
 */
export function parseAndValidateAiAssessment(rawOutput: string | unknown): AiReviewAssessment {
  const initial = typeof rawOutput === 'string' ? parseJsonString(rawOutput) : rawOutput;
  const payload = unwrapAgyEnvelope(initial);

  if (!isRecord(payload)) {
    throw new InvalidAiAssessmentError('AI review assessment must be a JSON object.');
  }

  const recommendation = payload.recommendation;
  if (
    typeof recommendation !== 'string' ||
    !VALID_RECOMMENDATIONS.has(recommendation as AiRecommendation)
  ) {
    throw new InvalidAiAssessmentError(
      `Invalid recommendation value: ${String(recommendation)}`
    );
  }

  const summary = assertNonEmptyString(payload.summary, 'summary');

  if (!isRecord(payload.specCompliance)) {
    throw new InvalidAiAssessmentError('Field "specCompliance" must be an object.');
  }
  if (typeof payload.specCompliance.satisfied !== 'boolean') {
    throw new InvalidAiAssessmentError('Field "specCompliance.satisfied" must be a boolean.');
  }
  const specRationale = assertNonEmptyString(
    payload.specCompliance.rationale,
    'specCompliance.rationale'
  );

  if (!isRecord(payload.testQuality)) {
    throw new InvalidAiAssessmentError('Field "testQuality" must be an object.');
  }
  if (typeof payload.testQuality.adequate !== 'boolean') {
    throw new InvalidAiAssessmentError('Field "testQuality.adequate" must be a boolean.');
  }
  const testRationale = assertNonEmptyString(
    payload.testQuality.rationale,
    'testQuality.rationale'
  );

  if (!Array.isArray(payload.findings)) {
    throw new InvalidAiAssessmentError('Field "findings" must be an array.');
  }

  const findings = payload.findings.map((finding, index) => validateFinding(finding, index));

  return {
    recommendation: recommendation as AiRecommendation,
    summary,
    specCompliance: {
      satisfied: payload.specCompliance.satisfied,
      rationale: specRationale,
    },
    testQuality: {
      adequate: payload.testQuality.adequate,
      rationale: testRationale,
    },
    findings,
  };
}
