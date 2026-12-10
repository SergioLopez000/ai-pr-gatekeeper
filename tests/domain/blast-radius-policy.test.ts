import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  assessBlastRadius,
  type ChangedFile,
  type PullRequestSnapshot,
} from '../../src/domain/index.js';

function createSnapshot(changedFiles: readonly ChangedFile[]): PullRequestSnapshot {
  return {
    repository: 'acme/billing-service',
    pullNumber: 42,
    headSha: 'abc123def456',
    baseRef: 'main',
    headRef: 'feat/invoice-rounding',
    authorLogin: 'coding-bot[bot]',
    title: 'Fix invoice line rounding',
    body: 'Closes #18',
    changedFiles,
    ciChecksPassed: true,
  };
}

describe('assessBlastRadius', () => {
  it('returns LOW and allows auto-approval for isolated feature and test changes', () => {
    const snapshot = createSnapshot([
      {
        path: 'src/billing/calculate-total.ts',
        status: 'modified',
        additions: 12,
        deletions: 4,
      },
      {
        path: 'tests/billing/calculate-total.test.ts',
        status: 'modified',
        additions: 24,
        deletions: 0,
      },
    ]);

    const result = assessBlastRadius(snapshot);

    assert.equal(result.riskLevel, 'LOW');
    assert.equal(result.requiresHumanApproval, false);
    assert.deepEqual(result.reasons, []);
  });

  it('escalates to CRITICAL when CI workflows or governance files are modified', () => {
    const snapshot = createSnapshot([
      {
        path: '.github/workflows/ci.yml',
        status: 'modified',
        additions: 3,
        deletions: 1,
      },
      {
        path: 'CODEOWNERS',
        status: 'modified',
        additions: 1,
        deletions: 0,
      },
    ]);

    const result = assessBlastRadius(snapshot);

    assert.equal(result.riskLevel, 'CRITICAL');
    assert.equal(result.requiresHumanApproval, true);
    assert.equal(result.reasons.length, 1);
    assert.equal(result.reasons[0]?.code, 'GOVERNANCE_OR_CI_PATH');
    assert.deepEqual(result.reasons[0]?.matchedPaths, ['.github/workflows/ci.yml', 'CODEOWNERS']);
  });

  it('detects security-sensitive files even when renamed out via previousPath', () => {
    const snapshot = createSnapshot([
      {
        path: 'src/utils/validator.ts',
        previousPath: 'src/auth/token-validator.ts',
        status: 'renamed',
        additions: 2,
        deletions: 2,
      },
    ]);

    const result = assessBlastRadius(snapshot);

    assert.equal(result.riskLevel, 'CRITICAL');
    assert.equal(result.requiresHumanApproval, true);
    assert.equal(result.reasons[0]?.code, 'SECURITY_SENSITIVE_PATH');
    assert.deepEqual(result.reasons[0]?.matchedPaths, ['src/auth/token-validator.ts']);
  });

  it('escalates dependency manifest and lockfile changes to prevent supply-chain surprises', () => {
    const snapshot = createSnapshot([
      {
        path: 'package.json',
        status: 'modified',
        additions: 1,
        deletions: 0,
      },
      {
        path: 'pnpm-lock.yaml',
        status: 'modified',
        additions: 35,
        deletions: 0,
      },
    ]);

    const result = assessBlastRadius(snapshot);

    assert.equal(result.riskLevel, 'CRITICAL');
    assert.equal(result.requiresHumanApproval, true);
    assert.equal(result.reasons[0]?.code, 'DEPENDENCY_SUPPLY_CHAIN');
    assert.deepEqual(result.reasons[0]?.matchedPaths, ['package.json', 'pnpm-lock.yaml']);
  });

  it('escalates database migrations and public API schemas', () => {
    const snapshot = createSnapshot([
      {
        path: 'prisma/migrations/001_init.sql',
        status: 'added',
        additions: 40,
        deletions: 0,
      },
      {
        path: 'docs/openapi.yaml',
        status: 'modified',
        additions: 10,
        deletions: 2,
      },
    ]);

    const result = assessBlastRadius(snapshot);

    assert.equal(result.riskLevel, 'CRITICAL');
    assert.equal(result.requiresHumanApproval, true);
    assert.equal(result.reasons[0]?.code, 'DATA_OR_CONTRACT_PATH');
    assert.deepEqual(result.reasons[0]?.matchedPaths, [
      'prisma/migrations/001_init.sql',
      'docs/openapi.yaml',
    ]);
  });

  it('escalates diffs exceeding line or file thresholds and empty diffs', () => {
    const oversizedLinesSnapshot = createSnapshot([
      {
        path: 'src/reporting/formatter.ts',
        status: 'modified',
        additions: 350,
        deletions: 60,
      },
    ]);

    const oversizedResult = assessBlastRadius(oversizedLinesSnapshot, {
      maxAutoApproveChangedLines: 400,
      maxAutoApproveFiles: 15,
    });

    assert.equal(oversizedResult.riskLevel, 'CRITICAL');
    assert.equal(oversizedResult.requiresHumanApproval, true);
    assert.equal(oversizedResult.reasons[0]?.code, 'DIFF_TOO_LARGE');

    const tooManyFilesSnapshot = createSnapshot(
      Array.from({ length: 4 }, (_, index) => ({
        path: `src/module-${index}/file.ts`,
        status: 'modified' as const,
        additions: 2,
        deletions: 1,
      }))
    );

    const tooManyFilesResult = assessBlastRadius(tooManyFilesSnapshot, {
      maxAutoApproveFiles: 3,
    });

    assert.equal(tooManyFilesResult.riskLevel, 'CRITICAL');
    assert.equal(tooManyFilesResult.requiresHumanApproval, true);
    assert.equal(tooManyFilesResult.reasons[0]?.code, 'DIFF_TOO_LARGE');

    const emptyResult = assessBlastRadius(createSnapshot([]));
    assert.equal(emptyResult.riskLevel, 'CRITICAL');
    assert.equal(emptyResult.requiresHumanApproval, true);
    assert.equal(emptyResult.reasons[0]?.code, 'EMPTY_DIFF');
  });

  it('never reports DIFF_TOO_LARGE when both size limits are unlimited', () => {
    const hugeSnapshot = createSnapshot(
      Array.from({ length: 120 }, (_, index) => ({
        path: `src/module-${index}/file.ts`,
        status: 'modified' as const,
        additions: 80,
        deletions: 20,
      }))
    );

    const unlimited = assessBlastRadius(hugeSnapshot, {
      maxAutoApproveChangedLines: Number.POSITIVE_INFINITY,
      maxAutoApproveFiles: Number.POSITIVE_INFINITY,
    });
    assert.equal(unlimited.reasons.some((reason) => reason.code === 'DIFF_TOO_LARGE'), false);
    assert.equal(unlimited.riskLevel, 'LOW');
    assert.equal(unlimited.requiresHumanApproval, false);

    const defaults = assessBlastRadius(hugeSnapshot);
    assert.equal(defaults.reasons[0]?.code, 'DIFF_TOO_LARGE');
  });

  it('escalates AI agent customization files and Gradle dependency manifests', () => {
    const agentFilesSnapshot = createSnapshot([
      {
        path: '.agents/hooks.json',
        status: 'added',
        additions: 15,
        deletions: 0,
      },
      {
        path: 'GEMINI.md',
        status: 'modified',
        additions: 4,
        deletions: 1,
      },
      {
        path: 'gradle/libs.versions.toml',
        status: 'modified',
        additions: 2,
        deletions: 1,
      },
      {
        path: 'app/build.gradle.kts',
        status: 'modified',
        additions: 3,
        deletions: 0,
      },
    ]);

    const result = assessBlastRadius(agentFilesSnapshot);

    assert.equal(result.riskLevel, 'CRITICAL');
    assert.equal(result.requiresHumanApproval, true);
    assert.deepEqual(
      result.reasons.map((reason) => reason.code),
      ['GOVERNANCE_OR_CI_PATH', 'DEPENDENCY_SUPPLY_CHAIN']
    );
    assert.deepEqual(result.reasons[0]?.matchedPaths, ['.agents/hooks.json', 'GEMINI.md']);
    assert.deepEqual(result.reasons[1]?.matchedPaths, [
      'gradle/libs.versions.toml',
      'app/build.gradle.kts',
    ]);
  });

  it('escalates linked tickets carrying test:manual unless manual QA is verified', () => {
    const baseFiles: readonly ChangedFile[] = [
      {
        path: 'app/src/main/java/com/books/RatingSelector.kt',
        status: 'modified',
        additions: 20,
        deletions: 5,
      },
    ];

    const unverifiedSnapshot: PullRequestSnapshot = {
      ...createSnapshot(baseFiles),
      linkedTickets: [
        {
          number: 9,
          title: 'feat: rating scale 1-10 with numeric selector',
          body: 'Acceptance criteria...',
          labels: ['type:feature', 'test:unit', 'test:manual'],
          hasManualVerificationComment: false,
        },
      ],
    };

    const unverifiedResult = assessBlastRadius(unverifiedSnapshot);
    assert.equal(unverifiedResult.riskLevel, 'CRITICAL');
    assert.equal(unverifiedResult.requiresHumanApproval, true);
    assert.equal(unverifiedResult.reasons[0]?.code, 'MANUAL_QA_REQUIRED');

    const verifiedSnapshot: PullRequestSnapshot = {
      ...createSnapshot(baseFiles),
      linkedTickets: [
        {
          number: 9,
          title: 'feat: rating scale 1-10 with numeric selector',
          body: 'Acceptance criteria...',
          labels: ['type:feature', 'test:unit', 'test:manual'],
          hasManualVerificationComment: true,
        },
      ],
    };

    const verifiedResult = assessBlastRadius(verifiedSnapshot);
    assert.equal(verifiedResult.riskLevel, 'LOW');
    assert.equal(verifiedResult.requiresHumanApproval, false);
  });
});
