# AI PR Gatekeeper

An exogenous, zero-runtime-dependency, privilege-separated AI Pull Request and Staging Promotion Gatekeeper for GitHub Actions.

Built with **Hexagonal Architecture** in TypeScript (Node.js 20+), `ai-pr-gatekeeper` combines deterministic safety gates with clean-room AI code & specification review so automated software factories can safely approve low-risk changes while rejecting defects and escalating high-blast-radius changes to human reviewers.

---

## Why Exogenous Gatekeeping Matters

Naive AI PR reviewers placed inside the target repository fail under real-world security and reliability constraints:

1. **GitHub Self-Approval Restrictions (`422 Unprocessable Entity`)**: GitHub rejects approvals from the same identity (`GITHUB_TOKEN` or bot) that opened the PR. An exogenous GitHub App provides a distinct reviewer identity.
2. **Self-Tampering by PRs**: If the reviewer workflow or prompt lives unguarded inside the target repository, a PR can modify its own reviewer rules.
3. **Author-Context Confirmation Bias**: Sharing conversation history with the coding agent causes blind spots; `ai-pr-gatekeeper` evaluates only the resulting diff, repository files, linked tickets, and SDD specs (`openspec/`).
4. **Prompt Injection & Trojan Source**: Untrusted PR titles, descriptions, issues, and diffs can carry bidirectional override characters (`U+202E`) or prompt-breakout instructions.
5. **Untrusted Agent Hooks Execution**: Agent CLIs auto-discover `.agents/hooks.json`, `GEMINI.md`, or `AGENTS.md` in the working directory. Running an AI CLI directly inside a PR checkout allows untrusted branches to execute arbitrary shell hooks before review begins.

---

## Architecture & 4-Stage Privilege Separation

Every evaluation is split across four air-gapped CLI executables so untrusted repository content never coexists with write-privileged GitHub tokens or executable repository hooks:

```mermaid
flowchart LR
  S1["1. Collect Snapshot (Read-Only Token)"] --> S2["2. Evaluate in Clean-Room (Zero Tokens, Empty CWD)"]
  S2 --> S3["3. Publish Verdict (Ephemeral App Token, SHA-Pinned)"]
  S3 --> S4["4. Finalize Promotion (qa:approved + Project v2 Done)"]
```

### Repository Layout

- **`src/domain/`**: Pure TypeScript core with zero external dependencies — immutable `PullRequestSnapshot`, `assessBlastRadius` rules, authoritative `resolveFinalVerdict` invariants, and outbound ports (`PullRequestContextPort`, `PromotionContextPort`, `CodeInspectorPort`, `AiReviewerPort`, `VerdictPublisherPort`, `PromotionFinalizerPort`).
- **`src/application/`**:
  - `security/untrusted-content-guard.ts`: Strips Trojan Source bidirectional characters and dangerous control bytes, enforces character budgets, and isolates untrusted inputs with cryptographic per-run boundary nonces (`<untrusted_<label>_<nonce>>`).
  - `validation/ai-assessment-validator.ts` & `validation/final-verdict-validator.ts`: Enforces strict JSON schema parsing and verifies domain consistency invariants on serialized `verdict.json` artifacts.
  - `formatting/verdict-markdown-formatter.ts`: Renders secret-redacted Markdown reports with commit-bound idempotency markers.
  - `use-cases/evaluate-change.use-case.ts`: Orchestrates blast-radius evaluation, deterministic CI short-circuiting, AI review, and final verdict resolution.
- **`src/adapters/`**:
  - `github/github-pr-context.adapter.ts`: Fetches PRs or `main..dev` commit ranges, resolves linked issues from `<type>/<N>-<slug>` branches and closing keywords, checks external deterministic CI runs, and verifies human exploratory QA comments.
  - `local-repo/local-code-inspector.adapter.ts`: Read-only, symlink-safe repository inspector blocking path traversal (`../`), `.git`, `node_modules`, `.env*`, and escaping symlinks.
  - `agy-cli/agy-cli-reviewer.adapter.ts`: Pre-reads bounded slices and `openspec/` specs in Node.js, strips environment secrets, and executes `agy` inside an empty `mkdtemp` clean-room directory.
  - `github/github-verdict-publisher.adapter.ts` & `github/github-promotion-finalizer.adapter.ts`: Verifies live `headSha` before posting PR reviews or idempotent Issue QA reports, applies `qa:approved`, and monotonically advances GitHub Projects v2 cards to `Done`.
- **`src/cli/`**: Privilege-separated executables (`collect-snapshot.cli.ts`, `evaluate-snapshot.cli.ts`, `publish-verdict.cli.ts`, `finalize-promotion.cli.ts`).
- **`action.yml` & Workflows**: Composite GitHub Action, self-CI (`.github/workflows/ci.yml`), reusable PR workflow (`.github/workflows/reusable-pr-gatekeeper.yml`), and the 3-job staging promotion workflow (`examples/libros-leidos/promote.yml`).

---

## Deterministic Safety Gates

Probabilistic LLM output never has the final word:

1. **Deterministic CI Short-Circuit**: If external CI checks are missing or failing on `headSha`, `evaluateChange` immediately returns `REQUEST_CHANGES` without invoking the AI reviewer.
2. **Blast-Radius Escalation (`assessBlastRadius`)**: Automatically classifies changes as `CRITICAL` (`requiresHumanApproval: true`) if any of the following trigger (inspecting both `path` and `previousPath` so renames cannot bypass):
   - `GOVERNANCE_OR_CI_PATH`: `.github/`, `.gitlab-ci`, `CODEOWNERS`, `.agents/`, `.claude/`, `GEMINI.md`, `AGENTS.md`, `CLAUDE.md`, `Dockerfile`, `docker-compose`, `terraform/`, `infra/`, `k8s/`, `helm/`.
   - `SECURITY_SENSITIVE_PATH`: `auth`, `security`, `crypto`, `rbac`, `oauth`, `jwt`, `permissions`, `secret`, `.env*`.
   - `DATA_OR_CONTRACT_PATH`: `migrations/`, `prisma/migrations/`, `drizzle/`, `db/migrate/`, `openapi.*`, `swagger.*`, `*.proto`, `graphql/schema*`.
   - `DEPENDENCY_SUPPLY_CHAIN`: `package.json`, lockfiles, Python manifests, `go.mod`, `Cargo.toml`, `build.gradle(.kts)`, `settings.gradle(.kts)`, `libs.versions.toml`, `gradle-wrapper.properties`, `gradle.lockfile`.
   - `DIFF_TOO_LARGE` / `EMPTY_DIFF`: Exceeding configurable thresholds (defaults: `400` changed lines / `15` files) or empty diffs.
     The `evaluate-snapshot` CLI reads `GATEKEEPER_MAX_AUTO_APPROVE_FILES` and `GATEKEEPER_MAX_AUTO_APPROVE_LINES`: a positive integer, or `unlimited` to switch that limit off. Unset or blank keeps the defaults. Only the size rule changes; path-based rules still escalate.
   - `MANUAL_QA_REQUIRED`: Linked tickets labeled `test:manual` lacking a human exploratory QA verification comment or `qa:approved` label.
3. **Authoritative Verdict Overrides (`resolveFinalVerdict`)**: Even if the LLM outputs `recommendation: "APPROVE"`, any `BLOCKING` finding, `specCompliance.satisfied === false`, or `testQuality.adequate === false` forces `REQUEST_CHANGES`. Clean `CRITICAL` changes emit `ESCALATE_HUMAN` (`COMMENT` + failing strict check).
4. **Clean-Room & Active Env Guard**: `evaluate-snapshot.cli.js` throws `PrivilegeSeparationError` before running if `PUBLISHER_TOKEN`, `ISSUE_WRITE_TOKEN`, `PROJECT_TOKEN`, or `GITHUB_APP_PRIVATE_KEY` is present in its environment, and launches `agy` with `--mode plan --sandbox --disable-slash-commands --json-schema` inside an empty temporary directory.

---

## Usage

### Option A — Autonomous 3-Job Staging Promotion (`dev -> main`)

Designed for promotion flows like `examples/libros-leidos/promote.yml` (`SergioLopez000/android-book-tracker`):

1. **`ai-qa-gate`** (runs on `[self-hosted, ai-gatekeeper]` for `refs/heads/dev`): Validates fast-forward ancestry and green `ci-gate`, audits `origin/main..sha` against linked Issues, `test:*` labels, and `openspec/` specs, and posts an idempotent QA report on each linked Issue.
   - `REQUEST_CHANGES` fails the job immediately and stops promotion.
   - `APPROVE` and `ESCALATE_HUMAN` both exit cleanly in `promotion-gate` mode so the graph proceeds conditionally.
2. **`human-approval`** (`environment: staging`): Runs **only** when `decision == 'ESCALATE_HUMAN'`, requiring human approval when manual QA (`test:manual`) or critical blast-radius paths are involved.
3. **`promote`**: Runs when `APPROVE` succeeded or when `ESCALATE_HUMAN` received human sign-off; fast-forwards `main` to the exact evaluated SHA, applies `qa:approved`, and advances Project v2 cards to `Done`.

### Option B — Composite Action & Reusable PR Workflow

Use the Composite Action directly inside any job:

```yaml
- uses: SergioLopez000/ai-pr-gatekeeper@<commit-sha>
  with:
    head-sha: ${{ github.event.pull_request.head.sha }}
    pull-number: ${{ github.event.pull_request.number }}
    github-read-token: ${{ github.token }}
    publisher-token: ${{ steps.app-token.outputs.token }}
    fail-mode: strict
```

Or call `.github/workflows/reusable-pr-gatekeeper.yml` from a centralized organization ruleset or repository workflow, minting the GitHub App token only after the clean-room AI evaluation step finishes.

---

## Required Setup (GitHub App & Self-Hosted Runner)

1. **Dedicated GitHub App**:
   - Repository permissions: `Pull requests: Read & write`, `Issues: Read & write`, `Contents: Read-only`, `Checks: Read-only`.
   - Store `GATEKEEPER_APP_ID` and `GATEKEEPER_PRIVATE_KEY` as GitHub Secrets (plus `PROJECT_TOKEN` if updating Organization/User Projects v2).
2. **Dedicated Self-Hosted Runner**:
   - Register a runner labeled `[self-hosted, ai-gatekeeper]` under a dedicated, low-privilege OS user with **Node.js >= 20.11** and **`agy` authenticated**.
   - Restrict `agy` runner execution to **private repositories** or **trusted protected branches** (`refs/heads/dev`), never untrusted fork PRs.

### CLI Environment Variables

| Variable | Used By | Description |
| :--- | :--- | :--- |
| `GATEKEEPER_REPOSITORY` | `collect`, `publish`, `finalize` | Target repository (`owner/name`). |
| `GATEKEEPER_HEAD_SHA` | `collect`, `publish`, `finalize` | Exact commit SHA evaluated and pinned. |
| `GATEKEEPER_PULL_NUMBER` | `collect`, `publish` | PR number, or `0` for `baseRef..headSha` promotion mode. |
| `GATEKEEPER_BASE_REF` / `GATEKEEPER_HEAD_REF` | `collect` | Branch refs for promotion compare diffs (`main` / `dev`). |
| `GATEKEEPER_REQUIRED_CHECKS` | `collect` | Optional comma-separated required check-run names (e.g. `ci-gate`); when omitted, all non-self external check runs must pass. |
| `GATEKEEPER_SELF_CHECKS` | `collect` | Optional comma-separated gatekeeper check-run names/prefixes excluded from CI gating. |
| `GATEKEEPER_SNAPSHOT_PATH` | `collect`, `evaluate` | Path to the intermediate sanitized snapshot JSON. |
| `GATEKEEPER_WORKSPACE_ROOT` | `evaluate` | Checked-out repository root for read-only inspection. |
| `GATEKEEPER_VERDICT_PATH` | `evaluate`, `publish` | Path to the persisted `FinalReviewVerdict` JSON. |
| `GATEKEEPER_FAIL_MODE` | `publish` | `strict` (default) or `promotion-gate`. |
| `GATEKEEPER_TICKET_NUMBERS` | `finalize` | Comma-separated issue numbers to label and advance to `Done`. |
| `GITHUB_READ_TOKEN` | `collect` | Read-only token used exclusively during snapshot collection. |
| `PUBLISHER_TOKEN` | `publish` | GitHub App installation token used only during verdict publishing. |
| `ISSUE_WRITE_TOKEN` / `PROJECT_TOKEN` | `finalize` | Tokens used after `main` fast-forwards to apply `qa:approved` and update Project v2. |

---

## Local Development

```bash
npm install
npm run typecheck
npm test
```

All unit, security-boundary, adapter, and 4-stage pipeline end-to-end tests run natively on Node.js 20+ via `node --test` with zero external runtime dependencies.
