---
name: agentos-repo-conventions
description: AgentOS repository layout, coding and security conventions, in-sandbox verification limits, forbidden paths, and how to turn edits of the read-only source snapshot into an agent-os.source-patch.v1 artifact for owner review.
---

# AgentOS source development

You edit a copy of the AgentOS source. You never touch the owner's real tree: you publish a patch, the owner reviews and approves each patch, and Control applies it (it checks live file hashes, backs up, runs `tsc`, and restores byte-for-byte on failure). Applying changes files only. It never restarts services, runs migrations, builds images or deploys, so do not claim any of those happened.

## Tools and paths

- The task names the read-only snapshot `/sandbox/library/profiles/<hash>`. That directory name is the base manifest hash, and every patch is checked against it.
- `skill_read` returns this file's `path`. The helper `agentos-source.mjs` is in the same directory.
- `sandbox_exec` runs bash under `/sandbox/work`. There is no network, so `pnpm install`, `git clone` and downloads fail.
- `artifact_publish` publishes one file under `/sandbox/work`.
- Snapshot files are root-owned and read-only. Always work on the prepared copy.

## Workflow

1. Load the skill with `skill_read({name:"agentos-repo-conventions"})`. Let `H` be its directory and `S` the snapshot path from the task.
2. Prepare the copy:
   `node $H/agentos-source.mjs prepare --snapshot $S --work /sandbox/work/agent-os`
   This copies the snapshot and makes it writable. It links third-party dependencies from `/opt/agent-os/node_modules`, and points `@agent-os/*` workspace packages at your copy, so your edits are what gets type-checked. Read the lockfile line it prints.
3. Read before editing. Match the style of neighbouring files exactly, and keep each change minimal and focused on the task.
4. Verify:
   `node $H/agentos-source.mjs verify --work /sandbox/work/agent-os -- <test files>`
   - The default runs `tsc --noEmit -p tsconfig.json` over the whole repository. It takes about 2 seconds and was measured in the agent image.
   - Test files after `--` run with `vitest run`.
5. Build the patch:
   `node $H/agentos-source.mjs patch --snapshot $S --work /sandbox/work/agent-os --out /sandbox/work/agentos-source.patch.json --summary "<what and why>"`
   - The helper refuses deletions, forbidden paths, non-UTF-8 files, more than 20 files and more than 256 KiB of post-images.
   - If it refuses, fix the problem. Never work around the policy.
6. Publish: `artifact_publish({path:"/sandbox/work/agentos-source.patch.json",media_type:"application/json"})`.
7. Final answer:
   - Changed files, with the reason for each.
   - The exact `tsc` and test results you observed.
   - What you could not verify.
   - Anything the owner must do by hand: restart, migration, image rebuild, dependency install, docs, deletions.

   Do not include secrets or long file contents.

## What verification can and cannot prove here

- **Works:** the full-repository `tsc --noEmit` check against your edited tree.
- **Works:** pure vitest files that need no services. Examples: `packages/contracts/src/*.test.ts` and `tests/integration/agent-route-inventory.test.ts`.
- **Does not work:**
  - Most `tests/integration/*.test.ts`. They create a real PostgreSQL database through `integrationFixture` and fail here with `Run pnpm agent-os setup first`.
  - Docker, OpenShell, macOS host bridge, VZ, OpenClaw Gateway and model calls.
  - Installing packages.

  Say which of these you could not run. Never report them as passed.
- **Dependency source:** third-party dependencies come from the agent image. If `prepare` warns that `pnpm-lock.yaml` differs, your `tsc` result may differ from the owner host.
- **Authority:** the Control-side `tsc` after apply is the authoritative gate.

## Repository layout

- `apps/control/src`: Fastify Control service. It holds routes, services, the scheduler and orchestration. `main.ts` registers everything.
- `apps/web/src`: React + Vite owner UI. All owner-facing text is Korean.
- `apps/host-bridge/src`: the macOS host bridge daemon.
- `packages/contracts/src`: zod contracts and `AppError`.
- `packages/db`: `migrations/NNNN_name.sql` and the `Database` helper.
- `packages/runtime`: OpenShell and Docker runtime, and library and work volumes.
- `packages/runner`: the in-sandbox Pi runner and its tools.
- `packages/knowledge` and `packages/providers`: knowledge and provider services.
- `packages/openclaw-agentos-control`: the OpenClaw plugin and its skills.
- `scripts/`: operator CLIs (services, backup, doctor, setup).
- `infra/`: Dockerfiles, native helpers and the Swift VZ runner.
- `tests/integration`: vitest suites, most of them backed by a real database.

## Conventions

- **Language and modules:** TypeScript ESM on Node 24 with `strict`. Relative imports carry the `.ts` extension, for example `import {x} from './y.ts'`. Workspace code is imported as `@agent-os/contracts` or `@agent-os/contracts/<module>`.
- **Style:** dense. One-line functions and compact expressions, matching the surrounding file. No reformatting of code you did not change.
- **Validation and errors:** validate every input with zod, putting shared schemas in `packages/contracts/src`. Raise errors as `new AppError(code,message,status)` and never swallow them.
- **Routes:**
  - Every new HTTP route must be classified in `apps/control/src/agent-route-policy.ts`. Unclassified routes fail startup.
  - New owner routes are `'deny'` for agents. Never widen the agent allow list.
  - Owner-only mutations use `auth.requireOwnerMutation`, which checks cookie and CSRF, and reject `principal.delegated` and `currentAgentAuthority()`.
- **Clean cutover:**
  - When you replace behaviour, migrate every caller and delete the obsolete code, CSS and tests.
  - No shims, deprecated aliases, TODOs, stubs, placeholders or mock fallbacks.
- **Truthful states:**
  - Report only real behaviour.
  - Unavailable is not zero, and uncertain stays uncertain.
  - Never claim completion you cannot verify.
- **Secrets:** never store, log, print or embed passwords, tokens or private keys, not even in tests or fixtures. Use clearly synthetic values.
- **Migrations:** forward only. Never edit an existing migration. A new migration must be `packages/db/migrations/<next number>_<name>.sql`, at most one per patch.
- **Tests:** permanent behavioural tests (boundaries, invariants, security) go in `tests/integration/*.test.ts` or `packages/*/src/*.test.ts`. Update the tests your change makes stale.
- **Docs:** when behaviour changes, keep `README.md`, `CHANGELOG.md`, `DEPLOYMENT.md` and `apps/web/PRODUCT.md` truthful. Each is editable in a patch.

## Paths a patch may not touch

- **Allowed:** files under `apps/`, `packages/`, `scripts/`, `tests/` and `infra/`, plus `README.md`, `CHANGELOG.md` and `DEPLOYMENT.md`.
- **Refused, even inside the allowed directories:**
  - `package.json`, `pnpm-lock.yaml` and `pnpm-workspace.yaml`.
  - `vendor/`.
  - Existing migrations.
  - Dockerfiles and `docker-bake.hcl`.
  - Identity JSON such as `infra/image-identities.json` and `*source-identity.json`.
  - Image package pins (`infra/**/*packages.json`) and `*.lock`.
  - Entitlements.
  - `.env*`, `.git`, `.private*`, `.qa`, `node_modules`, `dist`, `.build`, `coverage` and other hidden directories.
  - Credential-like files: keys, `*.pem`, `.npmrc`, `auth.json` and the like.

  If the task needs any of these, describe the change in your final answer for the owner to make by hand.
