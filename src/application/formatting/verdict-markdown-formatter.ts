import type {
  FinalReviewVerdict,
  GatekeeperDecision,
} from '../../domain/models/review-verdict.js';
import { redactSecrets } from '../../adapters/agy-cli/agy-cli-reviewer.adapter.js';

const DECISION_HEADINGS: Record<GatekeeperDecision, string> = {
  APPROVE: '## AI QA Gatekeeper: APPROVED',
  REQUEST_CHANGES: '## AI QA Gatekeeper: CHANGES REQUESTED',
  ESCALATE_HUMAN: '## AI QA Gatekeeper: ESCALATED FOR HUMAN QA',
};

/**
 * Builds a deterministic HTML comment marker used to avoid duplicate reports
 * on the same commit SHA and decision.
 */
export function buildVerdictIdempotencyMarker(
  verdict: Pick<FinalReviewVerdict, 'headSha' | 'decision'>
): string {
  return `<!-- ai-pr-gatekeeper:sha=${verdict.headSha}:decision=${verdict.decision} -->`;
}

/**
 * Formats a `FinalReviewVerdict` into a clean, secret-redacted GitHub Markdown report.
 */
export function formatVerdictMarkdown(verdict: FinalReviewVerdict): string {
  const marker = buildVerdictIdempotencyMarker(verdict);
  const heading = DECISION_HEADINGS[verdict.decision];
  const targetLabel =
    verdict.pullNumber > 0 ? `PR #${verdict.pullNumber}` : 'Staging Promotion';

  const lines: string[] = [
    marker,
    heading,
    '',
    `- **Evaluated Commit**: \`${verdict.headSha}\``,
    `- **Risk Level**: \`${verdict.riskLevel}\``,
    `- **Target**: ${targetLabel}`,
    '',
    '### Summary',
    redactSecrets(verdict.summary),
    '',
    '### Gatekeeper Reasons',
    ...(verdict.reasons.length > 0
      ? verdict.reasons.map((reason) => `- ${redactSecrets(reason)}`)
      : ['- No additional reasons recorded.']),
  ];

  if (verdict.findings.length > 0) {
    lines.push('', '### Findings');
    for (const finding of verdict.findings) {
      const location =
        finding.line !== undefined
          ? `${finding.filePath}:${finding.line}`
          : finding.filePath;
      lines.push(
        `- **[${finding.severity}][${finding.category}]** \`${location}\` — ${redactSecrets(finding.message)}`
      );
    }
  }

  return lines.join('\n');
}
