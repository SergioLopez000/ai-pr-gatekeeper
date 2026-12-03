# AI PR Gatekeeper

An exogenous, privilege-separated Pull Request and QA gatekeeper designed for GitHub Actions. Built with Hexagonal Architecture to decouple deterministic safety policies and domain rules from LLM runners and GitHub API adapters.

## Architecture Roadmap

1. **Domain & Contracts** *(completed)*: Pure TypeScript models, deterministic blast-radius classification, strict verdict resolution invariants, and outbound ports.
2. **Context & Sanitization (Read-Only)** *(completed)*: Pull request snapshot extraction, symlink-safe repository inspection, and untrusted-input isolation against prompt injection.
3. **Agentic Reviewer Engine** *(completed)*: Clean-room `agy` CLI reviewer, strict JSON schema validation, OpenSpec/ticket context assembly, and `evaluateChange` orchestration.
4. **Isolated Verdict Publisher** *(completed)*: Strict verdict artifact validation, idempotent PR/Issue QA reporting bound to `headSha`, `qa:approved` labeling, and monotonic Project v2 `Done` sync.
5. **GitHub Actions Packaging** *(completed)*: Privilege-separated CLI executables, composite `action.yml`, reusable PR workflow, *Libros Leidos* 3-job promotion workflow, and end-to-end tests.

## Privilege Separation Model

Every evaluation runs in three isolated phases so untrusted repository content can never access write tokens or execute hooks:

1. `collect-snapshot.cli.js` (`GITHUB_READ_TOKEN` only): Fetches PR or `main..dev` diffs, linked issues, `test:*` labels, and deterministic CI check status into a read-only snapshot JSON.
2. `evaluate-snapshot.cli.js` (**zero GitHub tokens**): Enforces `PrivilegeSeparationError` if any write credential is present, runs deterministic blast-radius rules, pre-inspects repository files via `LocalCodeInspectorAdapter`, and invokes `agy --mode plan --sandbox --disable-slash-commands` inside an empty temporary directory.
3. `publish-verdict.cli.js` (`PUBLISHER_TOKEN` minted only after Step 2): Re-validates domain invariants on the verdict artifact, verifies live `headSha` to prevent TOCTOU drift, and submits PR reviews or idempotent Issue QA reports.
4. `finalize-promotion.cli.js` (`ISSUE_WRITE_TOKEN` + `PROJECT_TOKEN` after `main` fast-forwards): Labels promoted issues with `qa:approved` and monotonically advances GitHub Project v2 cards to `Done`.

## Setup for *Libros Leidos* (`SergioLopez000/android-book-tracker`)

1. **Dedicated GitHub App**:
   - Permissions: `Pull requests: Read & write`, `Issues: Read & write`, `Contents: Read-only`, `Checks: Read-only`.
   - Store `GATEKEEPER_APP_ID` and `GATEKEEPER_PRIVATE_KEY` as secrets in the target repository or organization.
2. **Dedicated Self-Hosted Runner**:
   - Register a runner labeled `[self-hosted, ai-gatekeeper]` under a dedicated low-privilege OS account with `agy` authenticated and Node.js 20 installed.
   - Keep `ai-qa-gate` restricted to trusted branches (`refs/heads/dev`) or private repositories.
3. **Wire `promote.yml`**:
   - Replace `.github/workflows/promote.yml` in `SergioLopez000/android-book-tracker` with [examples/libros-leidos/promote.yml](examples/libros-leidos/promote.yml), pinning the `ai-pr-gatekeeper` `ref` to a tagged release or commit SHA.

## Development

```bash
npm install
npm run typecheck
npm test
```
