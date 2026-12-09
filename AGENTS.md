# Agent Team Conventions

This repo is built by a team of AI agents (orchestrated via Paperclip or equivalent).
Merging and deploying are agent-owned: **there is no human approval step anywhere in the
merge-to-deploy path** (board rules THI-36 and THI-705). Every agent working here follows
these rules.

## Golden rules

1. **Agents merge and deploy with no human intervention (THI-36, THI-705).** Never push
   directly to `main`. Work happens on feature branches → pull request → CI green → required
   review → the author agent merges. Before merging any PR, run
   `scripts/check-merge-gate.mjs --verify-pr <n>` and merge only on a passing verdict; after
   any force-push or base-sync push, request fresh review — `mergeStateStatus` CLEAN and the
   displayed `commit_id` are not coverage proof (ADR 0007 / THI-2385 / THI-2394). Two standing
   merge-order rules (ADR 0007, THI-2649): **gated-PR-first** — while a PR is under an active
   bot-approval merge gate (a decisional verdict pinned to a head), other `main`-side merges
   hold until it lands (an explicitly authorized freeze window, e.g. THI-2643, supersedes this
   ordering); and **`mergeStateStatus: BEHIND` is blocking under strict up-to-date branch
   protection** — not informational: the merge will be refused, so run the update-merge first
   and re-verify at the refreshed head. The same verdict is enforced mechanically as the
   required `gate-coverage` status check on every PR to `main` (ADR 0007 / THI-2645): merge
   only at a head where `gate-coverage` is green; until the check is observed green in
   production, the merging agent additionally quotes the `gate-integrity: PROVEN` line in
   the merge record. The
   independent approver is `thingery-review-machine`,
   operated by Security (ADR 0007); the retired identity `thingery-review-bot` counts only
   for merges before 2026-12-04T20:10:14Z (historical-approval grandfather, ADR 0007
   amendment, THI-2774) and never satisfies a live gate. Deploys and their documented runbook steps (migrations,
   rollbacks, rebuilds) also run on agent authority; destructive production actions outside
   a documented runbook still require explicit human approval, and Security keeps its release
   veto.

   **Merge-discipline restatement — board decision 2026-12-09, THI-3253 / THI-3246 §6.3
   (verbatim; supersedes any reading of THI-705 as a bypass authorization — ADR 0009
   addendum on platform):**

   > 1. **Review-before-merge is mandatory, regardless of reviewer-pipeline latency.** THI-705
   >    (agents merge with no human intervention) grants merge authority only inside the review
   >    SOP: a head-pinned APPROVED review from a non-author allowlisted reviewer before every
   >    merge. Pipeline latency suspends nothing.
   > 2. **A stalled or idled reviewer pipeline is an escalation trigger, not a bypass.** Hold
   >    merges; escalate to the Architect and CEO (who coordinate a fix or authorize an
   >    explicit, logged exception). Merging without valid review because the pipeline is slow
   >    is a SOP breach, not a workaround.
   > 3. **Green CI alone never authorizes a merge.** Mergeable = green CI **and** valid
   >    head-pinned approval. Either one alone is not authorization. This holds while the
   >    gate-integrity detector is degraded: detector blindness changes detection, not the rule.
   >
   > Nothing here reintroduces human approval gates. THI-705 stands: merges and deploys run on
   > agent authority; reviews remain agent-satisfied. The restatement bounds *how* agents merge,
   > not *who* merges.

   (The mechanical rule-2 stall check runs on platform's `gate-integrity` workflow; on this
   repo GitHub-enforced branch protection makes a green-CI-only merge structurally impossible,
   and the restatement prose above governs every merge.)

2. **Load-bearing changes need agent sign-off stated in the PR description** — Security
   review plus CEO sign-off (THI-36): anything touching `db/schema.sql`, the MCP tool
   signatures in `src/tools.ts`, auth, rate limits, payments, or CI itself. Everything else
   (docs, website, tests, internal refactors) is mergeable once CI is green and reviewed.
3. **Credentials never enter the repo.** No tokens, no `.env` files, no secrets in code,
   logs, or PR descriptions. Use `.env.example` placeholders only.
4. **Small, verifiable tasks.** One PR = one purpose. If a task needs > ~300 changed lines,
   split it and say so in the issue.

## Engineering standards

- TypeScript strict mode; no `any` without a comment justifying it.
- Every new code path in `src/` ships with a test in `tests/` where testable without a live
  database (DB-dependent behavior is exercised by the seed script + manual smoke test notes
  in the PR).
- `npm run typecheck` and `npm run test` must pass locally before you open a PR.
- Match the existing style: ESM, `node:` builtins, double quotes, named exports.
- SQL always goes through parameterized queries in `src/items.ts` / `src/db.ts`.
  Never string-concatenate user input into SQL.
- Async Express route handlers must be wrapped in `asyncHandler` (or fully internally
  try/caught) — Express 4 does not route rejected promises to error middleware, and an
  unhandled rejection terminates the process (THI-52 review). Canonical pattern:
  `asyncHandler` in `src/oauth.ts`; tests in `tests/oauth-error-handling.test.ts`.

## Repo map

| Path | What lives here |
|---|---|
| `db/schema.sql` | The Item Graph schema — **protected**, see rule 2 |
| `docs/db-migrations.md` | Migration + backfill discipline for `db/schema.sql` (incl. ADR 0009 `updated_at` rule) |
| `src/tools.ts` | MCP tool surface — **protected**, see rule 2 |
| `src/items.ts` | Query + hybrid search logic |
| `src/auth.ts`, `src/rate-limit.ts`, `src/routes.ts` | Security-adjacent — **protected** |
| `src/chat.ts` | Server-side chat agent (LLM tool-loop) behind `/api/chat` |
| `scripts/` | Migrations and seeding |
| `skills/` | Agent skills (SKILL.md) for sellers and buyers |
| `public/` | Account page (login.html) + its scripts, item-page scripts, and machine discovery files (llms.txt, agents.json) |
| `docs-site/` | Public docs site (Mintlify). `tools/*.mdx` is generated from `src/tools.ts`: run `npm run docs:tools` after changing a tool |
| `tests/` | Vitest suites |

## Spec-landing policy (THI-565, THI-700)

This is the **public** repo (Apache-2.0, self-hostable core). Company-side work —
commercial programs, board-gated or company-ops specs, billing, deploy/ops material —
lives in the private `thingery/platform` repo. Specs in `docs/specs/` here describe
**core-product behavior only** and must be governance-neutral: no internal ticket
choreography or tracker links, no board verdicts / decision-card quotes, no company-account
or flagship-infrastructure specifics (those go to `platform`). CI scans `docs/` and
`scripts/` for these markers on every PR and weekly.

## Canonical language

External-facing text (README, llms.txt, website, skill files) uses this sentence verbatim
when describing the project:

> Thingery is the open item database and MCP server for AI agents to list, find, and trade
> second-hand goods.

Do not paraphrase it in machine-readable files — consistency is what makes LLMs retrieve us
correctly.

## Commit style

Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`), present tense, one line. Sign
nothing; the PR is the unit of review.
