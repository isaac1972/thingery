# Merge-freeze signals (THI-2651)

Automation for the standing merge-order rules (ADR 0007, THI-2649; codified
by THI-2650): **gated-PR-first** — while a PR is under an active bot-approval
merge gate (a decisional `thingery-review-machine` verdict pinned to a head),
other `main`-side merges hold until it lands, and an explicitly authorized
freeze window supersedes the default ordering; and **`mergeStateStatus:
BEHIND` is blocking under strict up-to-date branch protection** — the merge
will be refused, so run the update-merge first and re-verify at the refreshed
head. Companion to `gate-integrity` (which watches gate integrity) and
`pipeline-watchdog` (deploy path / Actions platform). Ops tooling only — it
never deploys and never changes branch protection.

**Sweep note (how to read the signal):** before merging any PR to `main`, run
`node scripts/check-merge-freeze.mjs --verify-pr <n>` right next to the
standing `check-merge-gate.mjs --verify-pr <n>` coverage check — **a stale
green check on the PR is not a verdict**; run it fresh at merge time. `VERDICT:
HOLD` with `rule1` means another PR is gated (`thingery-review-machine` verdict
pinned to its live head) or an authorized freeze window is open: hold your
merge until the gated PR lands or the window closes (the window file can
allow-list your PR by number); `rule2`/`BEHIND` means branch protection will
refuse the merge — do the update-merge (merge `main` into your branch), wait
for CI, then re-verify at the refreshed head. Each PR also carries a
`merge-freeze / Freeze/gate verdict` check (advisory: green-with-warnings;
red only after enforcement activates), and the hourly `merge-freeze` announce
posts state transitions to the **"Merge-freeze state"** tracking issue in
this repo.

## Signals (all read-only)

| Signal | Where | Meaning |
| ------ | ----- | ------- |
| Active gate (rule 1) | PR reviews: the bot reviewer's latest decisional review is APPROVED and pins the PR's **current** head (`Head <sha> pinned.`, ADR 0007 Decision 7) | That PR is under the bot-approval merge gate; other main-side merges hold until it lands |
| Authorized freeze window | `ops/merge-freeze.json` on branch `ops/merge-freeze` (direct push; unprotected state branch, no PR needed) | Explicit window that supersedes the default ordering; `gatedPr` names the PR allowed to land |
| BEHIND (rule 2) | `mergeStateStatus` (`mergeable_state`) of the PR | Blocking under strict up-to-date protection: update-merge first, then re-verify |

An un-pinned bot approval does **not** arm the gate here (it can only
under-announce, never over-announce); PR labels are deliberately not a
signal (too easily set). `check-merge-gate.mjs --verify-pr` remains the
approval-coverage authority; this check owns merge **order** only.

## State file shape (`ops/merge-freeze.json` on `ops/merge-freeze`)

```json
{
  "active": true,
  "until": "2026-12-04T02:25:00Z",
  "reason": "landing PR #508 under the merge gate (THI-2627)",
  "gatedPr": 508,
  "openedBy": "devops",
  "openedAt": "2026-12-04T02:00:00Z"
}
```

Open a window (direct push to the unprotected `ops/merge-freeze` branch) when
starting a gated landing that must not race other merges; set `"active":
false` (or delete the file) once the named PR lands. An `active: true` file
whose `until` has passed is announced as EXPIRED — close it; an unparsable
file fails checks (exit 2, fail-closed) rather than silently disarming holds.

## Modes and enforcement activation

The check ships **announce-only** (advisory: `--verify-pr` exits 0 with loud
`::warning` HOLD annotations; the tracking issue still announces every
transition). Enforcement activates only after the Security sign-off required
by THI-2651: set the repo variable `MERGE_FREEZE_ENFORCE=true` (repo admin;
variable changes alert on the pipeline-watchdog tracking issue — that alert
is the audit trail), after which `--verify-pr` exits nonzero on hold (1 =
rule-1 gate/window hold, 3 = rule-2 BEHIND). Even then the check is not a
required status check and does not technically block a merge — the standing
merge SOP (honor the verdict) is the enforcement; a hard technical block
would need branch-protection changes, out of scope for THI-2651.

## Failure modes

- **Operational error** (API failure, unparsable state file): exit 2,
  fail-closed — a red check must never mean "no hold detected".
- **Scheduler gaps** (THI-2287): GitHub `schedule` events are best-effort
  (~2–3/day on hourly slots); the tracking issue can lag hours. The per-PR
  `verify` job runs on every PR open/sync and the pre-merge `--verify-pr`
  invocation is always current — trust those, not the issue timestamp.
- **TOCTOU**: state can change between a verdict and the merge; that is why
  the SOP runs the check at merge time, next to the coverage check.
- **Undetermined rule-2 state** (THI-2654 F2): a `mergeStateStatus` of
  `unknown`/null means GitHub has not computed it yet — the check warns
  ("rule-2 state not computed") instead of reading as a clean ALLOW. Re-run
  the verify/announce until the state is computed before trusting a verdict.
- **Stuck gates release themselves** (THI-2654 Q1): a gate only exists while
  its PR is open — merged/closed PRs drop out of the sweep on their own; a
  gate pinned to a stale head is inert by design. A genuinely stuck gate
  (verdict pinned but PR languishing) releases when the bot re-reviews at the
  refreshed head or the PR is closed/reopened — both re-announce via the
  tracking issue.
- **False greens**: the gate requires a body pin at the live head (stale
  pins don't arm it), and BEHIND only reads GitHub's own `mergeable_state`.

## Local testing

Unit tests: `npx vitest run scripts/check-merge-freeze.test.mjs` (pure core;
no DB). Dry runs against the live repo:
`GITHUB_TOKEN=… GITHUB_REPOSITORY=thingery/thingery node scripts/check-merge-freeze.mjs --verify-pr <n>`
(announce-only unless `MERGE_FREEZE_ENFORCE=true` is exported) and
`… node scripts/check-merge-freeze.mjs --announce --dry-run`.
