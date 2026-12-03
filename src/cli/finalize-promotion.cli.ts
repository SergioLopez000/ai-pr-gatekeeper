import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { TicketPromotionOutcome } from '../domain/ports/promotion-finalizer.port.js';
import type { HttpFetchFn } from '../adapters/github/github-pr-context.adapter.js';
import {
  GitHubPromotionFinalizerAdapter,
  LIBROS_LEIDOS_BOARD_CONFIG,
  type ProjectBoardConfig,
} from '../adapters/github/github-promotion-finalizer.adapter.js';

/**
 * Dependencies accepted by `runFinalizePromotionCli`.
 */
export interface FinalizePromotionCliDeps {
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

function parseTicketNumbers(raw: string | undefined): readonly number[] {
  if (!raw || raw.trim().length === 0) {
    return [];
  }

  const numbers: number[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    const parsed = Number(trimmed);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new Error(`Invalid ticket number in GATEKEEPER_TICKET_NUMBERS: ${trimmed}`);
    }
    numbers.push(parsed);
  }
  return numbers;
}

function resolveBoardConfig(env: NodeJS.ProcessEnv): ProjectBoardConfig {
  return {
    projectId: env.PROJECT_ID?.trim() || LIBROS_LEIDOS_BOARD_CONFIG.projectId,
    statusFieldId:
      env.STATUS_FIELD_ID?.trim() || LIBROS_LEIDOS_BOARD_CONFIG.statusFieldId,
    options: {
      backlog: env.OPT_BACKLOG?.trim() || LIBROS_LEIDOS_BOARD_CONFIG.options.backlog,
      ready: env.OPT_READY?.trim() || LIBROS_LEIDOS_BOARD_CONFIG.options.ready,
      inProgress:
        env.OPT_IN_PROGRESS?.trim() || LIBROS_LEIDOS_BOARD_CONFIG.options.inProgress,
      inReview: env.OPT_IN_REVIEW?.trim() || LIBROS_LEIDOS_BOARD_CONFIG.options.inReview,
      inDevQa: env.OPT_IN_DEV_QA?.trim() || LIBROS_LEIDOS_BOARD_CONFIG.options.inDevQa,
      done: env.OPT_DONE?.trim() || LIBROS_LEIDOS_BOARD_CONFIG.options.done,
    },
  };
}

/**
 * Applies `qa:approved` and moves promoted issue cards to `Done` on Project #2
 * after `main` has fast-forwarded to `headSha`.
 */
export async function runFinalizePromotionCli(
  deps: FinalizePromotionCliDeps
): Promise<readonly TicketPromotionOutcome[]> {
  const repository = requireEnv(deps.env, 'GATEKEEPER_REPOSITORY');
  const headSha = requireEnv(deps.env, 'GATEKEEPER_HEAD_SHA');
  const skipLabel = deps.env.GATEKEEPER_SKIP_LABEL?.trim().toLowerCase() === 'true';
  const issueToken = skipLabel
    ? deps.env.ISSUE_WRITE_TOKEN?.trim()
    : requireEnv(deps.env, 'ISSUE_WRITE_TOKEN');
  const ticketNumbers = parseTicketNumbers(deps.env.GATEKEEPER_TICKET_NUMBERS);

  if (ticketNumbers.length === 0) {
    return [];
  }

  const projectToken = skipLabel
    ? requireEnv(deps.env, 'PROJECT_TOKEN')
    : deps.env.PROJECT_TOKEN?.trim();
  const boardConfig = projectToken ? resolveBoardConfig(deps.env) : undefined;

  const finalizer = new GitHubPromotionFinalizerAdapter({
    ...(issueToken ? { issueToken } : {}),
    skipLabel,
    ...(projectToken ? { projectToken } : {}),
    ...(boardConfig ? { boardConfig } : {}),
    ...(deps.fetchFn ? { fetchFn: deps.fetchFn } : {}),
  });

  return finalizer.finalizeStagingPromotion({
    repository,
    headSha,
    ticketNumbers,
  });
}

async function main(): Promise<void> {
  const outcomes = await runFinalizePromotionCli({ env: process.env });
  for (const outcome of outcomes) {
    console.log(
      `Ticket #${outcome.issueNumber}: labelAdded=${outcome.labelAdded}, boardTransition=${outcome.boardTransition}`
    );
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`finalize-promotion failed: ${message}`);
    process.exitCode = 1;
  });
}
