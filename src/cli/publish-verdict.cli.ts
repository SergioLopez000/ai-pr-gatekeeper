import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { FinalReviewVerdict } from '../domain/models/review-verdict.js';
import { formatVerdictMarkdown } from '../application/formatting/verdict-markdown-formatter.js';
import { parseAndValidateFinalVerdict } from '../application/validation/final-verdict-validator.js';
import type { HttpFetchFn } from '../adapters/github/github-pr-context.adapter.js';
import { GitHubVerdictPublisherAdapter } from '../adapters/github/github-verdict-publisher.adapter.js';

/**
 * Controls how `ESCALATE_HUMAN` maps to the step exit code.
 */
export type GatekeeperFailMode = 'strict' | 'promotion-gate';

/**
 * Dependencies accepted by `runPublishVerdictCli`.
 */
export interface PublishVerdictCliDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchFn?: HttpFetchFn;
}

/**
 * Result returned by `runPublishVerdictCli`.
 */
export interface PublishVerdictCliResult {
  readonly verdict: FinalReviewVerdict;
  readonly exitCode: number;
}

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseOptionalNonNegativeInt(
  raw: string | undefined,
  name: string
): number | undefined {
  if (!raw || raw.trim().length === 0) {
    return undefined;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be an integer >= 0, received: ${raw}`);
  }
  return parsed;
}

function parseFailMode(raw: string | undefined): GatekeeperFailMode {
  const normalized = (raw?.trim() || 'strict').toLowerCase();
  if (normalized === 'strict' || normalized === 'promotion-gate') {
    return normalized;
  }
  throw new Error(
    `GATEKEEPER_FAIL_MODE must be 'strict' or 'promotion-gate', received: ${raw}`
  );
}

/**
 * Re-validates a persisted `verdict.json`, publishes the commit-bound GitHub review
 * or idempotent issue QA comment, writes the GitHub step summary, and returns the
 * enforced exit code.
 */
export async function runPublishVerdictCli(
  deps: PublishVerdictCliDeps
): Promise<PublishVerdictCliResult> {
  const verdictPath = requireEnv(deps.env, 'GATEKEEPER_VERDICT_PATH');
  const publisherToken = requireEnv(deps.env, 'PUBLISHER_TOKEN');
  const repository = requireEnv(deps.env, 'GATEKEEPER_REPOSITORY');
  const headSha = requireEnv(deps.env, 'GATEKEEPER_HEAD_SHA');
  const pullNumber = parseOptionalNonNegativeInt(
    deps.env.GATEKEEPER_PULL_NUMBER,
    'GATEKEEPER_PULL_NUMBER'
  );
  const failMode = parseFailMode(deps.env.GATEKEEPER_FAIL_MODE);

  const rawVerdict = await fs.readFile(verdictPath, 'utf8');
  const verdict = parseAndValidateFinalVerdict(rawVerdict, {
    repository,
    headSha,
    ...(pullNumber !== undefined ? { pullNumber } : {}),
  });

  const publisher = new GitHubVerdictPublisherAdapter({
    token: publisherToken,
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
  });
  await publisher.publishVerdict(verdict);

  const summaryPath = deps.env.GITHUB_STEP_SUMMARY?.trim();
  if (summaryPath) {
    await fs.appendFile(summaryPath, `${formatVerdictMarkdown(verdict)}\n`, 'utf8');
  }

  const exitCode =
    failMode === 'promotion-gate'
      ? verdict.decision === 'REQUEST_CHANGES'
        ? 1
        : 0
      : verdict.shouldFailStatusCheck
        ? 1
        : 0;

  return { verdict, exitCode };
}

async function main(): Promise<void> {
  const result = await runPublishVerdictCli({ env: process.env });
  console.log(
    `Published verdict for ${result.verdict.repository} (${result.verdict.headSha}): decision=${result.verdict.decision}, exitCode=${result.exitCode}.`
  );
  process.exitCode = result.exitCode;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`publish-verdict failed: ${message}`);
    process.exitCode = 1;
  });
}
