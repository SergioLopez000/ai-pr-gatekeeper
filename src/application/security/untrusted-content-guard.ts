import { randomBytes } from 'node:crypto';

/**
 * Security signals detected while sanitizing untrusted repository or PR content.
 */
export type SuspiciousInputSignal =
  | 'BIDI_CONTROL_CHARS'
  | 'CONTROL_BYTES'
  | 'DELIMITER_ESCAPE_ATTEMPT';

/**
 * Result of deterministic text sanitization.
 */
export interface SanitizedTextResult {
  readonly sanitized: string;
  readonly wasTruncated: boolean;
  readonly detectedSignals: readonly SuspiciousInputSignal[];
}

/**
 * Result of wrapping untrusted content inside a nonce-protected spotlighting block.
 */
export interface WrappedUntrustedBlock {
  readonly wrapped: string;
  readonly wasTruncated: boolean;
  readonly detectedSignals: readonly SuspiciousInputSignal[];
}

const DEFAULT_MAX_CHARS = 12_000;
const BIDI_CONTROL_REGEX = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
// eslint-disable-next-line no-control-regex
const DANGEROUS_CONTROL_REGEX = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;
const CLOSING_DELIMITER_REGEX = /<\/untrusted_/gi;

/**
 * Generates an unpredictable per-run 16-character hex nonce used to isolate
 * untrusted pull request content from trusted system prompts.
 */
export function createBoundaryNonce(): string {
  return randomBytes(8).toString('hex');
}

/**
 * Strips Trojan Source bidirectional control characters and dangerous ASCII control bytes,
 * normalizes line endings, and enforces a strict character budget.
 */
export function sanitizeUntrustedText(
  raw: string,
  options: { readonly maxChars?: number } = {}
): SanitizedTextResult {
  const maxChars = Math.max(0, options.maxChars ?? DEFAULT_MAX_CHARS);
  const signals: SuspiciousInputSignal[] = [];

  let cleaned = raw.replace(/\r\n?/g, '\n');

  if (BIDI_CONTROL_REGEX.test(cleaned)) {
    signals.push('BIDI_CONTROL_CHARS');
    cleaned = cleaned.replace(BIDI_CONTROL_REGEX, '');
  }

  if (DANGEROUS_CONTROL_REGEX.test(cleaned)) {
    signals.push('CONTROL_BYTES');
    cleaned = cleaned.replace(DANGEROUS_CONTROL_REGEX, '');
  }

  let wasTruncated = false;
  if (cleaned.length > maxChars) {
    wasTruncated = true;
    cleaned = `${cleaned.slice(0, maxChars)}\n...[TRUNCATED]`;
  }

  return {
    sanitized: cleaned,
    wasTruncated,
    detectedSignals: signals,
  };
}

/**
 * Sanitizes untrusted text and wraps it in a nonce-bound delimiter block so
 * external PR content cannot spoof prompt boundaries.
 */
export function wrapUntrustedBlock(params: {
  readonly label: string;
  readonly content: string;
  readonly nonce: string;
  readonly maxChars?: number;
}): WrappedUntrustedBlock {
  const safeLabel =
    params.label
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '') || 'content';

  const sanitizedResult = sanitizeUntrustedText(params.content, {
    ...(params.maxChars !== undefined ? { maxChars: params.maxChars } : {}),
  });

  const signals = new Set<SuspiciousInputSignal>(sanitizedResult.detectedSignals);
  let body = sanitizedResult.sanitized;

  const hasNonceInjection = params.nonce.length > 0 && body.includes(params.nonce);
  const hasClosingTagInjection = CLOSING_DELIMITER_REGEX.test(body);

  if (hasNonceInjection || hasClosingTagInjection) {
    signals.add('DELIMITER_ESCAPE_ATTEMPT');
    if (params.nonce.length > 0) {
      body = body.split(params.nonce).join('[REDACTED_NONCE]');
    }
    body = body.replace(CLOSING_DELIMITER_REGEX, '<\\/untrusted_');
  }

  const tagName = `untrusted_${safeLabel}_${params.nonce}`;
  const wrapped = `<${tagName}>\n${body}\n</${tagName}>`;

  return {
    wrapped,
    wasTruncated: sanitizedResult.wasTruncated,
    detectedSignals: Array.from(signals),
  };
}
