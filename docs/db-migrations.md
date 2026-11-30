# Database migrations & backfills

Owner: Architect. This is the runbook for changes to `db/schema.sql` and one-shot backfill scripts. `db/schema.sql` is a **protected path** (AGENTS.md rule 2, THI-36): every change to it needs a written spec plus Security review and CEO sign-off stated in the PR before implementation.

## How migrations run

- `npm run db:migrate` and the deploy flow (`docs/deploy-vps.md` §5) apply `db/schema.sql` as **one multi-statement query — a single implicit transaction** — before the new code starts. There is no down-migration: every block must be idempotent and replay-safe, because the whole file re-runs on every deploy.
- House pattern (see the existing blocks in the file for examples): `ADD COLUMN IF NOT EXISTS` for expand; NULL-guarded one-time backfills (`UPDATE ... WHERE col IS NULL`) so replays are no-ops; expand-contract — destructive steps (drops, constraint tightening) only in a later deploy, after the code tolerating the old shape is gone and a clean backup is verified. Rollback is a code revert; leftover additive columns are harmless residue.
- One-shot scripts (`scripts/backfill-*.ts`) are for work that must not re-run on every deploy. They run under the app's DB role and meet the same idempotency bar.

## Backfill rules

1. **Idempotent and replay-safe.** A re-run must be a no-op (NULL-guard, `ON CONFLICT DO NOTHING`, or an existence check). The file re-applies on every deploy.
2. **Preserve `updated_at` in content-neutral backfills** (ADR 0009, THI-694). The `set_updated_at()` trigger stamps every `UPDATE` on `items`, `wanted_items`, and `buyer_intents`. A bulk backfill that does not semantically change item content (a new column with a default or flag, derived data such as embeddings, representation changes) must not rewrite `updated_at` history — the THI-308 grandfather backfill erased it for every row and turned a benign fact into a multi-hour incident investigation (THI-692). Until the transaction-scoped opt-out guard ships in the trigger (ADR 0009 §Decision; protected-path change behind the THI-36 gate), a content-neutral bulk `UPDATE` on those tables must either defer or carry an explicit preservation plan in the PR. Content-changing updates — anything a seller or buyer would perceive — always stamp; never suppress `updated_at` for those.
3. **Say what and why in the block comment.** Each migration block names what runs, when it was deployed, and the THI issue; link the ADR whenever a migration pattern has one (e.g. ADR 0005 for photo-gating, ADR 0009 for `updated_at` preservation).
