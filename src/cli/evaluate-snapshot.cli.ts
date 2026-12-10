import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PullRequestSnapshot } from '../domain/models/pull-request-snapshot.js';
import type { FinalReviewVerdict } from '../domain/models/review-verdict.js';
import { evaluateChange } from '../application/use-cases/evaluate-change.use-case.js';
import {
  AgyCliReviewerAdapter,
  type CliProcessRunnerFn,
} from '../adapters/agy-cli/agy-cli-reviewer.adapter.js';
import { LocalCodeInspectorAdapter } from '../adapters/local-repo/local-code-inspector.adapter.js';
import { parseBlastRadiusConfigFromEnv } from './blast-radius-env.js';

/**
 * Error thrown when write-privileged credentials are present in the
 * read-only AI evaluation step environment.
 */
export class PrivilegeSeparationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PrivilegeSeparationError';
  }
}

/**
 * Dependencies accepted by `runEvaluateSnapshotCli`.
 */
export interface EvaluateSnapshotCliDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly processRunner?: CliProcessRunnerFn;
}

const FORBIDDEN_WRITE_ENV_KEYS = [
  'PUBLISHER_TOKEN',
  'ISSUE_WRITE_TOKEN',
  'PROJECT_TOKEN',
  'GITHUB_APP_PRIVATE_KEY',
] as const;

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseOptionalPositiveInt(raw: string | undefined, name: string): number | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer, received: ${raw}`);
  }
  return parsed;
}

function assertNoWriteCredentialsInEnv(env: NodeJS.ProcessEnv): void {
  const presentKeys = FORBIDDEN_WRITE_ENV_KEYS.filter((key) => {
    const val = env[key];
    return typeof val === 'string' && val.trim().length > 0;
  });

  if (presentKeys.length > 0) {
    throw new PrivilegeSeparationError(
      `Write credentials must never be present in the AI evaluation step environment (found: ${presentKeys.join(', ')}).`
    );
  }
}

/**
 * Evaluates a collected `PullRequestSnapshot` using local read-only repository
 * inspection and clean-room `agy` CLI execution, persisting `FinalReviewVerdict`.
 */
export async function runEvaluateSnapshotCli(
  deps: EvaluateSnapshotCliDeps
): Promise<FinalReviewVerdict> {
  assertNoWriteCredentialsInEnv(deps.env);

  const snapshotPath = requireEnv(deps.env, 'GATEKEEPER_SNAPSHOT_PATH');
  const workspaceRoot = requireEnv(deps.env, 'GATEKEEPER_WORKSPACE_ROOT');
  const verdictPath = requireEnv(deps.env, 'GATEKEEPER_VERDICT_PATH');
  const agyBinaryPath = deps.env.GATEKEEPER_AGY_BIN?.trim();
  const model = deps.env.GATEKEEPER_AGY_MODEL?.trim();
  const timeoutSeconds = parseOptionalPositiveInt(
    deps.env.GATEKEEPER_TIMEOUT_SECONDS,
    'GATEKEEPER_TIMEOUT_SECONDS'
  );

  const blastRadiusConfig = parseBlastRadiusConfigFromEnv(deps.env);

  const rawSnapshot = await fs.readFile(snapshotPath, 'utf8');
  const snapshot = JSON.parse(rawSnapshot) as PullRequestSnapshot;

  const inspector = new LocalCodeInspectorAdapter({ workspaceRoot });
  const aiReviewer = new AgyCliReviewerAdapter({
    ...(agyBinaryPath ? { agyBinaryPath } : {}),
    ...(model ? { model } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    envSource: deps.env,
    ...(deps.processRunner ? { processRunner: deps.processRunner } : {}),
  });

  const verdict = await evaluateChange({
    snapshot,
    inspector,
    aiReviewer,
    blastRadiusConfig,
  });

  await fs.mkdir(path.dirname(verdictPath), { recursive: true });
  await fs.writeFile(verdictPath, JSON.stringify(verdict, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });

  const githubOutputPath = deps.env.GITHUB_OUTPUT?.trim();
  if (githubOutputPath) {
    const outputLines = [
      `decision=${verdict.decision}`,
      `risk_level=${verdict.riskLevel}`,
      `should_fail_check=${String(verdict.shouldFailStatusCheck)}`,
      `linked_tickets=${(verdict.linkedTicketNumbers ?? []).join(',')}`,
      `verdict_path=${verdictPath}`,
    ].join('\n');
    await fs.appendFile(githubOutputPath, `${outputLines}\n`, 'utf8');
  }

  return verdict;
}

async function main(): Promise<void> {
  const verdict = await runEvaluateSnapshotCli({ env: process.env });
  console.log(
    `Evaluated ${verdict.repository} (${verdict.headSha}): decision=${verdict.decision}, riskLevel=${verdict.riskLevel}.`
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`evaluate-snapshot failed: ${message}`);
    process.exitCode = 1;
  });
}
