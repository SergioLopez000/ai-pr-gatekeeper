import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PullRequestSnapshot } from '../domain/models/pull-request-snapshot.js';
import {
  GitHubPullRequestContextAdapter,
  type HttpFetchFn,
} from '../adapters/github/github-pr-context.adapter.js';

/**
 * Dependencies accepted by `runCollectSnapshotCli`.
 */
export interface CollectSnapshotCliDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchFn?: HttpFetchFn;
}

function requireEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function parseOptionalNonNegativeInt(raw: string | undefined, name: string): number {
  if (!raw || raw.trim().length === 0) {
    return 0;
  }
  const parsed = Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be an integer >= 0, received: ${raw}`);
  }
  return parsed;
}

/**
 * Collects a sanitized PR or branch-promotion snapshot via read-only GitHub APIs
 * and writes it to `GATEKEEPER_SNAPSHOT_PATH`.
 */
export async function runCollectSnapshotCli(
  deps: CollectSnapshotCliDeps
): Promise<PullRequestSnapshot> {
  const repository = requireEnv(deps.env, 'GATEKEEPER_REPOSITORY');
  const snapshotPath = requireEnv(deps.env, 'GATEKEEPER_SNAPSHOT_PATH');
  const pullNumber = parseOptionalNonNegativeInt(
    deps.env.GATEKEEPER_PULL_NUMBER,
    'GATEKEEPER_PULL_NUMBER'
  );
  const headSha = deps.env.GATEKEEPER_HEAD_SHA?.trim();
  const baseRef = deps.env.GATEKEEPER_BASE_REF?.trim() || 'main';
  const headRef = deps.env.GATEKEEPER_HEAD_REF?.trim() || 'dev';
  const readToken = deps.env.GITHUB_READ_TOKEN?.trim();
  const selfChecksRaw =
    deps.env.GATEKEEPER_SELF_CHECKS ??
    'ai-pr-gatekeeper,ai-qa-gate,ai qa gate,exogenous ai pr review';
  const selfCheckNames = selfChecksRaw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const requiredChecksRaw = deps.env.GATEKEEPER_REQUIRED_CHECKS ?? '';
  const requiredCheckNames = requiredChecksRaw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const adapter = new GitHubPullRequestContextAdapter({
    ...(readToken ? { token: readToken } : {}),
    selfCheckNames,
    ...(requiredCheckNames.length > 0 ? { requiredCheckNames } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
  });

  let snapshot: PullRequestSnapshot;
  if (pullNumber > 0) {
    snapshot = await adapter.loadSnapshot({
      repository,
      pullNumber,
      ...(headSha ? { expectedHeadSha: headSha } : {}),
    });
  } else {
    if (!headSha) {
      throw new Error(
        'Missing required environment variable for promotion mode: GATEKEEPER_HEAD_SHA'
      );
    }
    snapshot = await adapter.loadPromotionSnapshot({
      repository,
      baseRef,
      headSha,
      headRef,
    });
  }

  await fs.mkdir(path.dirname(snapshotPath), { recursive: true });
  await fs.writeFile(snapshotPath, JSON.stringify(snapshot, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
  });

  return snapshot;
}

async function main(): Promise<void> {
  const snapshot = await runCollectSnapshotCli({ env: process.env });
  console.log(
    `Collected snapshot for ${snapshot.repository} (${snapshot.headSha}) with ${snapshot.changedFiles.length} changed file(s).`
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`collect-snapshot failed: ${message}`);
    process.exitCode = 1;
  });
}
