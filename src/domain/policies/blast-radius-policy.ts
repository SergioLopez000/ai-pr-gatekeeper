import { getTotalChangedLines, type PullRequestSnapshot } from '../models/pull-request-snapshot.js';

/**
 * Risk classification assigned deterministically before AI evaluation.
 */
export type RiskLevel = 'LOW' | 'MEDIUM' | 'CRITICAL';

/**
 * Machine-readable code identifying why a deterministic blast radius rule triggered.
 */
export type BlastRadiusRuleCode =
  | 'GOVERNANCE_OR_CI_PATH'
  | 'SECURITY_SENSITIVE_PATH'
  | 'DATA_OR_CONTRACT_PATH'
  | 'DEPENDENCY_SUPPLY_CHAIN'
  | 'DIFF_TOO_LARGE'
  | 'EMPTY_DIFF'
  | 'MANUAL_QA_REQUIRED';

/**
 * Individual escalation trigger produced by the blast radius policy.
 */
export interface BlastRadiusReason {
  readonly code: BlastRadiusRuleCode;
  readonly message: string;
  readonly matchedPaths?: readonly string[];
}

/**
 * Output of the deterministic blast radius evaluation.
 */
export interface BlastRadiusAssessment {
  readonly riskLevel: RiskLevel;
  readonly requiresHumanApproval: boolean;
  readonly reasons: readonly BlastRadiusReason[];
}

/**
 * Configurable thresholds for deterministic auto-approval eligibility.
 */
export interface BlastRadiusConfig {
  readonly maxAutoApproveChangedLines: number;
  readonly maxAutoApproveFiles: number;
}

export const DEFAULT_BLAST_RADIUS_CONFIG: BlastRadiusConfig = {
  maxAutoApproveChangedLines: 400,
  maxAutoApproveFiles: 15,
};

interface PathRule {
  readonly code: Extract<
    BlastRadiusRuleCode,
    | 'GOVERNANCE_OR_CI_PATH'
    | 'SECURITY_SENSITIVE_PATH'
    | 'DATA_OR_CONTRACT_PATH'
    | 'DEPENDENCY_SUPPLY_CHAIN'
  >;
  readonly message: string;
  readonly patterns: readonly RegExp[];
}

const PATH_RULES: readonly PathRule[] = [
  {
    code: 'GOVERNANCE_OR_CI_PATH',
    message: 'Changes touch CI/CD, governance, agent customization, or infrastructure definitions.',
    patterns: [
      /(^|\/)\.github(\/|$)/i,
      /(^|\/)\.gitlab-ci(\.ya?ml)?$/i,
      /(^|\/)CODEOWNERS$/i,
      /(^|\/)(\.agents?|_agents?|\.claude)(\/|$)/i,
      /(^|\/)(GEMINI|AGENTS|CLAUDE)\.md$/i,
      /(^|\/)Dockerfile(\.[^/]+)?$/i,
      /(^|\/)docker-compose(\.[^/]+)?\.ya?ml$/i,
      /(^|\/)(terraform|infra|k8s|helm)(\/|$)/i,
    ],
  },
  {
    code: 'SECURITY_SENSITIVE_PATH',
    message: 'Changes touch authentication, authorization, cryptography, or secret configuration.',
    patterns: [
      /(^|\/|[_.-])(auth|security|crypto|rbac|oauth|jwt|permissions|secret)s?(\/|[._-]|$)/i,
      /(^|\/)\.env(\.[^/]+)?$/i,
    ],
  },
  {
    code: 'DATA_OR_CONTRACT_PATH',
    message: 'Changes touch database migrations or public API schema contracts.',
    patterns: [
      /(^|\/)(migrations|prisma\/migrations|drizzle|db\/migrate)(\/|$)/i,
      /(^|\/)(openapi|swagger)\.[^/]+$/i,
      /\.proto$/i,
      /(^|\/)graphql\/schema(\.[^/]+)?$/i,
    ],
  },
  {
    code: 'DEPENDENCY_SUPPLY_CHAIN',
    message: 'Changes modify dependency manifests or lockfiles requiring supply-chain verification.',
    patterns: [
      /(^|\/)(package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements\.txt|pyproject\.toml|poetry\.lock|go\.mod|Cargo\.toml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|libs\.versions\.toml|gradle-wrapper\.properties|gradle\.lockfile)$/i,
    ],
  },
];

/**
 * Normalizes repository-relative paths to forward slashes without leading `./` or `/`.
 */
function normalizeRepoPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/^(\.\/)+/, '')
    .replace(/^\/+/, '');
}

/**
 * Evaluates deterministic blast radius rules on a pull request snapshot.
 * Both `path` and `previousPath` are inspected so renames cannot bypass escalation.
 */
export function assessBlastRadius(
  snapshot: PullRequestSnapshot,
  config: Partial<BlastRadiusConfig> = {}
): BlastRadiusAssessment {
  const effectiveConfig: BlastRadiusConfig = {
    maxAutoApproveChangedLines:
      config.maxAutoApproveChangedLines ?? DEFAULT_BLAST_RADIUS_CONFIG.maxAutoApproveChangedLines,
    maxAutoApproveFiles:
      config.maxAutoApproveFiles ?? DEFAULT_BLAST_RADIUS_CONFIG.maxAutoApproveFiles,
  };

  const reasons: BlastRadiusReason[] = [];

  if (snapshot.changedFiles.length === 0) {
    reasons.push({
      code: 'EMPTY_DIFF',
      message: 'Pull request contains no changed files and requires human inspection.',
    });
    return {
      riskLevel: 'CRITICAL',
      requiresHumanApproval: true,
      reasons,
    };
  }

  for (const rule of PATH_RULES) {
    const matchedPaths = new Set<string>();

    for (const file of snapshot.changedFiles) {
      const candidates = [file.path, file.previousPath].filter(
        (candidate): candidate is string => Boolean(candidate)
      );

      for (const candidate of candidates) {
        const normalized = normalizeRepoPath(candidate);
        if (rule.patterns.some((pattern) => pattern.test(normalized))) {
          matchedPaths.add(normalized);
        }
      }
    }

    if (matchedPaths.size > 0) {
      reasons.push({
        code: rule.code,
        message: rule.message,
        matchedPaths: Array.from(matchedPaths),
      });
    }
  }

  const totalChangedLines = getTotalChangedLines(snapshot);
  const fileCount = snapshot.changedFiles.length;

  if (
    fileCount > effectiveConfig.maxAutoApproveFiles ||
    totalChangedLines > effectiveConfig.maxAutoApproveChangedLines
  ) {
    reasons.push({
      code: 'DIFF_TOO_LARGE',
      message: `Diff exceeds auto-approval budget (${fileCount} files / ${totalChangedLines} lines vs limit ${effectiveConfig.maxAutoApproveFiles} files / ${effectiveConfig.maxAutoApproveChangedLines} lines).`,
    });
  }

  const unverifiedManualTickets = (snapshot.linkedTickets ?? []).filter((ticket) => {
    const hasManualLabel = ticket.labels.some(
      (label) => label.trim().toLowerCase() === 'test:manual'
    );
    return hasManualLabel && ticket.hasManualVerificationComment !== true;
  });

  if (unverifiedManualTickets.length > 0) {
    const ticketRefs = unverifiedManualTickets.map((ticket) => `#${ticket.number}`).join(', ');
    reasons.push({
      code: 'MANUAL_QA_REQUIRED',
      message: `Linked ticket(s) ${ticketRefs} require manual exploratory QA verification (test:manual) before staging promotion.`,
    });
  }

  if (reasons.length > 0) {
    return {
      riskLevel: 'CRITICAL',
      requiresHumanApproval: true,
      reasons,
    };
  }

  return {
    riskLevel: 'LOW',
    requiresHumanApproval: false,
    reasons: [],
  };
}
