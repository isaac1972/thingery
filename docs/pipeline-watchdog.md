# Pipeline watchdogs (THI-2197)

Cheap detection layer for silent pipeline failure modes. The merge gate has its
own detector (`gate-integrity`); this one watches the **deploy path** and the
**Actions platform**. It is ops tooling only — it never deploys anything.

| Watch                          | Cadence              | Failure mode it catches                                                            | Precedent                |
| ------------------------------ | -------------------- | ---------------------------------------------------------------------------------- | ------------------------ |
| Deploy-variable change         | hourly (public)      | A deploy arm switch (`DEPLOY_ENABLED`, `WEB_DEPLOY_ENABLED` on `thingery/platform`) flips silently | 2026-11-29 flip of both switches, no audit trail |
| Deployed-SHA ancestry          | hourly (both repos)  | Force-push rewrite of `main`; merges that never deploy                              | THI-640 (2026-11-11)     |
| Actions liveness canary        | hourly + weekly      | Org-wide Actions outage / startup failures                                          | THI-640                  |
| Actions billing probe          | weekly (Mon 06:37 UTC) | Minutes overage; failed billing reads                                            | THI-640                  |

Workflows: `.github/workflows/pipeline-watchdog.yml` in **both** repos — the
public repo covers `DEPLOY_ENABLED` + the org billing probe; `thingery/platform`
runs the same script on the ThinkPad runner for `WEB_DEPLOY_ENABLED` and the
web deploy chain (repo-scoped tokens cannot read across repos; billing is
org-level, so the API probe lives in the public repo).

## How it works

- **Variables**: every repo variable is snapshotted as a SHA-256 map — values
  are never stored, printed, or transmitted anywhere (host IPs would otherwise
  land in alerts). Any change is a finding; names ending in `ENABLED` (the arm
  switches) are critical.
- **Deployed SHA**: the newest successful run of `deploy.yml` on `main` defines
  "deployed". The check then:
  - alerts immediately when the deployed SHA is **not an ancestor** of `main`
    HEAD (or unknown to git — the force-push/rewrite signature);
  - alerts when `main` is ahead of the deployed SHA, no deploy run is in
    flight, and the oldest undeployed commit is older than the 2-hour grace
    window. On the platform repo (path-filtered deploys) a gap with no
    `apps/web/**` or workflow changes is expected lag and never alerts.
- **State** lives in `pipeline-watchdog-state.json` on branch
  `ops/watchdog-state` (auto-created). It contains hashes only; it is written
  only when the snapshot actually changes, so the branch history is a change
  log. Deleting the branch resets the baseline (next run re-baselines
  silently).
- **Alerts** land on the "Pipeline watchdog alerts" tracking issue in the same
  repo, deduplicated per fingerprint marker (`watchdog-fp=…`): variable-change
  alerts are per-occurrence (fingerprint includes the workflow run id), so a
  repeat of the same change re-alerts and a rerun of the same run never
  double-reports; a persistent condition reports once, and a new change,
  billing cycle, or calendar day (for liveness) re-alerts. Only alerts posted
  by the workflow bot count toward dedupe — quoted or pasted markers in
  follow-up comments never suppress a future alert.

## Internal ops visibility

The tracking issue is GitHub-side. A scheduled **ops triage routine** on the
internal ops tracker (Mon/Thu 08:00 UTC, DevOps) reads both repos' watchdog
run history and any open "Pipeline watchdog alerts" issue and posts the
status to the internal board — that is the operator-visible signal. Worst-case
detection latency for the board therefore adds up to the triage cadence;
GitHub alerts for variable/ancestry findings exist within ~1h of a change,
while liveness-canary alerts add the 24h threshold plus schedule/runner
delivery gaps on top (not hard-bounded — see the canary section below). If
you see an alert issue before DevOps does, flag it on the internal task.

## What each alert means — first response

### Deploy variable `added`/`removed`/`changed` (`ENABLED` = critical)

Someone created/deleted/flipped a repo variable. **If you did not do it, treat
it as an incident** (precedent: the 2026-11-29 flip was discovered by hand, not
detected). First response:

1. Check the audit trail: the alert shows old/new value hashes; compare with
   intent. Check org audit log (Settings → Audit log → "variables") for who/when.
2. If unintentional: restore the value (`gh variable set <NAME> --body <value>`)
   and record the restoration as a follow-up comment on the tracking issue —
   the flip-back itself produces its own alert, closing the loop.
3. If intentional: comment who/when/why on the tracking issue. The alert stays
   as the audit trail; that is its job.

While an arm switch is `false`, pushes to `main` do **not** deploy — the
deploy-drift alert below will fire after the grace window as a consequence.

### Deployed SHA is NOT an ancestor of main

Force-push rewrite of `main`, or the deployed SHA vanished from history. Treat
any unreviewed rewrite as an incident (ADR 0007 context). First response:

1. `gh api /repos/<repo>/events` or the org audit log → identify the force-push
   actor and the orphaned commits.
2. Verify whether the current `main` tip went through the PR gate
   (`gate-integrity` has the merge-by-merge reconstruction; cross-check its
   tracking issue for the window).
3. Re-deploy the restored tip (`gh workflow run deploy.yml`) once `main` is
   known-good, and record the incident.

### main is ahead of the deployed SHA (deploy drift)

Merged commits never reached production (THI-640 signature), or deploys are
paused (arm switch off — expect a variable alert on the same issue). First
response:

1. `gh run list --workflow=deploy.yml --limit 5` — if a run failed, fix the
   cause and re-run (`gh workflow run deploy.yml`).
2. If no run exists at all for the drifted SHA: either the switch is off
   (restore it) or Actions was down (see liveness/billing below).
3. On `thingery/platform`: a gap that touches no `apps/web/**` file is
   expected lag — the detector already excludes it; if you see this alert
   there, a web change really did skip deploy.

### Actions billing read failed

The probe could not read org billing. Only fires when `ACTIONS_BILLING_TOKEN`
is configured (or under the drill). Response: check the token's expiry/scope
(classic PAT, `admin:billing`, org owner), rotate if needed, update the
`ACTIONS_BILLING_TOKEN` secret in `thingery/thingery`. Without the token the
probe intentionally degrades to canary-only (logged, never alerted).

### Actions minutes overage

`used > included` for the cycle. Exceeding the spending limit rejects every
job org-wide (THI-640). Response: raise the spending limit before the cycle
ends (org owner), or cut hosted-runner usage; note that hosted minutes only
come from this repo (the platform repo runs on its own runner).

### Actions liveness canary degraded

A scheduled workflow has had no successful run for >24h, or runs are
`startup_failure`/`stuck` in the last 24h — the org-wide kill signature
(billing failure kills every job at startup). The 24h threshold (THI-2287)
matches observed scheduler reality: GitHub delivers `schedule` events
best-effort with no SLA — on the */30 cron only ~2-3 of the nominal 48 daily
slots materialize (quiet gaps median ~8.8h, max 13.8h over
2026-11-24..12-01) — so a quiet gap is healthy, and the canary counts the
last success of ANY trigger: a day with merges never pages.

**Bound caveat (THI-2308):** 24h bounds the canary *threshold*, not
end-to-end detection latency — the canary only evaluates when the watchdog
itself runs, and those runs ride the same best-effort `schedule` delivery
plus runner availability. Worst case is threshold + delivery gaps and is not
hard-bounded; a total Actions outage can silence this GitHub-side detector
entirely (the operator-visible backstop is then the scheduled ops triage
routine's run-history read). If a tighter bound is ever required, escalate to
an external pinger (response item 4) — do not shrink this threshold.

Response:

1. Check the billing alert above / org Settings → Billing → Actions.
2. Check GitHub status (githubstatus.com) for Actions incidents.
3. Once resolved, re-run `gh workflow run pipeline-watchdog.yml` and confirm
   the hourly schedule resumes; verify a deploy follows the next `main` push.
4. If a day-scale heartbeat is ever too slow for a workflow, give it an
   explicit trigger instead (`repository_dispatch` from a pinger on the VPS)
   — do not shrink this threshold back under the observed 13.8h worst
   healthy gap (THI-2287).

## Drills (detection proven, production untouched)

Each detector is proven by a deliberate drill (THI-2197 acceptance). All
drills run via `workflow_dispatch` on `pipeline-watchdog.yml` and are marked
`[DRILL]` on the tracking issue:

- **Variable detector** — real flip (safe window: no merge pending; flipping
  `DEPLOY_ENABLED=false` only skips deploys of pushes that land in the
  window): `gh variable set DEPLOY_ENABLED -R thingery/thingery --body false`,
  wait for the next hourly run, verify the critical alert + flip-back alert
  after restoring. Injected variant (no production touch): dispatch with
  `drill_var: DEPLOY_ENABLED=false`.
- **Ancestry detector** — dispatch with `drill_deployed_sha`:
  - an old `main` commit → proves the drift path (deployed-SHA behind main);
  - a side-branch SHA never merged → proves the rewrite path
    (not-an-ancestor). `main` history itself is never rewritten.
- **Billing read failure** — dispatch `mode: billing`,
  `drill_billing_failure: true` → proves the read-failure alert path
  end-to-end.

Drill alerts stay on the tracking issue as evidence; their fingerprints are
per-run like any other variable-change finding, so they never mask later real
findings.

## Provisioning the billing token (optional, org owner)

The API probe needs a classic PAT of an org **owner** with the
`admin:billing` scope, stored as the `ACTIONS_BILLING_TOKEN` secret in
`thingery/thingery`. Until then, every weekly probe logs
`ACTIONS_BILLING_TOKEN not configured — canary-only` and the liveness canary
(hourly) is the org-wide outage detector.

## Local testing

`node --test`-style unit tests live in `tests/check-pipeline-watchdog.test.ts`
(`npx vitest run tests/check-pipeline-watchdog.test.ts`). Dry runs:
`GITHUB_TOKEN=… GITHUB_REPOSITORY=thingery/thingery node scripts/check-pipeline-watchdog.mjs --mode watchdog --dry-run`.
