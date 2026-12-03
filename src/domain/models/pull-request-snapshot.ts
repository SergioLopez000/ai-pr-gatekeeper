/**
 * Git change status for a file included in a pull request diff.
 */
export type FileChangeStatus = 'added' | 'modified' | 'removed' | 'renamed';

/**
 * Single file entry within a pull request snapshot.
 *
 * SECURITY: `patch` contains untrusted external repository content and must never
 * be treated as trusted instructions when passed to an LLM.
 */
export interface ChangedFile {
  readonly path: string;
  readonly previousPath?: string;
  readonly status: FileChangeStatus;
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string;
}

/**
 * Linked GitHub issue specification and label metadata associated with a PR or promotion range.
 *
 * SECURITY: `title` and `body` originate from external GitHub issues and must be
 * treated as untrusted external inputs.
 */
export interface LinkedTicketSpec {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly hasManualVerificationComment?: boolean;
}

/**
 * SDD specification document loaded from `openspec/` to verify implementation fidelity.
 */
export interface OpenSpecDocument {
  readonly path: string;
  readonly content: string;
}

/**
 * Immutable snapshot of a pull request or branch promotion range evaluated by the gatekeeper.
 *
 * SECURITY: `title`, `body`, `linkedIssueBody`, `linkedTickets`, `openSpecDocuments`,
 * and every file `patch` are untrusted external inputs originating from contributors
 * or coding agents. They are susceptible to prompt injection and must be isolated
 * before reaching any probabilistic reviewer.
 */
export interface PullRequestSnapshot {
  readonly repository: string;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly baseRef: string;
  readonly headRef: string;
  readonly authorLogin: string;
  readonly title: string;
  readonly body: string;
  readonly linkedIssueBody?: string;
  readonly linkedTickets?: readonly LinkedTicketSpec[];
  readonly openSpecDocuments?: readonly OpenSpecDocument[];
  readonly changedFiles: readonly ChangedFile[];
  readonly ciChecksPassed: boolean;
}

/**
 * Extracts normalized `test:*` labels from a ticket's label list (for example `test:unit`, `test:manual`).
 */
export function extractRequiredTestLabels(labels: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  for (const raw of labels) {
    const normalized = raw.trim().toLowerCase();
    if (normalized.startsWith('test:')) {
      seen.add(normalized);
    }
  }
  return Array.from(seen);
}

/**
 * Computes the total number of added and deleted lines across all changed files.
 */
export function getTotalChangedLines(snapshot: PullRequestSnapshot): number {
  return snapshot.changedFiles.reduce(
    (total, file) => total + Math.max(0, file.additions) + Math.max(0, file.deletions),
    0
  );
}
