# ADR 0007: Second reviewer identity (`thingery-review-bot`) and the 1-review merge gate

- **Status:** Accepted, amended 2026-10-31 (board ruling THI-225; security review THI-224; implementation THI-446). Reviewer identity amended from GitHub App to machine user after live drill evidence — see Decision. Amended 2026-11-17 (THI-957): Decision 3 credential-delivery wording aligned with the implemented runtime-scoped env mechanism; approve-last rule added to Consequences (review-attachment race observed on PR #316). Amended 2026-11-19 (THI-1074; CEO decision from the THI-1054 sweep review THI-1057): Decision 6 adds a **named second reviewer for Security-authored PRs**, and Decision 3's "Security never authors PRs" assumption is corrected — see the exception record for PR #339. Amended 2026-11-21 (THI-836): a Security-owned scheduled sweep re-queues mechanical re-approval for approvals dismissed by a push. Amended 2026-11-24 (THI-1375; security review THI-1377): Decision 6 gains the **proven-pure update-merge carve-out** — a named second review survives a pure update-merge of `origin/main` when the executor sha256-proves the PR patch byte-identical in the PR thread; approve-last and void-on-any-other-push are unchanged (motivating case: PR #375). Amended 2026-11-26 (THI-1641; origin: THI-1634 verdict on PR #401): Decision 7 adds the **verdict-backed approval rule** — every bot approval must cite a verdict on the review issue submitted at or before the approval, review runs are single-flight per review issue, and an approval without a corresponding verdict is suspect — investigate, never auto-trusted. Amended 2026-11-29 (THI-1989; Security review THI-1991, R1–R3; implementation THI-1997): Decision 7 adds submission-integrity mandates — read-back citations, unconditional citation, pre-submit dedupe, helper-mandatory submissions, live-head pinning (R1), citation-copy binding (R2), verdict-record head-pin format — effective at the submission helper's merge date; the detection control gains body-pinned head coverage. Amended 2026-12-04 (THI-2649; origin: the PR #508 stale-approval treadmill, THI-2633/THI-2643; codified THI-2650): Consequences gain the **gated-PR-first merge-order rule** (default ordering for merges into `main`; an explicitly authorized freeze window supersedes) and the **BEHIND-is-blocking rule** — under strict up-to-date branch protection, `mergeStateStatus: BEHIND` blocks a merge attempt instead of being informational. Amended 2026-12-06 (THI-3078; trigger: incident THI-3057, public #556; Security review + CEO sign-off recorded on the change PR): rule v2 is **ACTIVATED** on the public repo — `RULE_V2_SINCE = 2026-12-06T12:00:00Z`, the platform THI-3071 declared instant — see the rule-v2-activation amendment at the end of this ADR. Amended 2026-12-09 (THI-2645, remediating THI-2644): the THI-2394 standing pre-merge SOP gains mechanical enforcement — the `--verify-pr` verdict additionally runs as the required `gate-coverage` status check on every PR to `main` (appended amendment at the end of this ADR). Amended 2026-12-09 (THI-3455; DevOps inspection filed by Security from the THI-3453 PR #595 machine review): Consequences gain the **native merge-base dismissal note** — approval dismissals on base-branch advances are GitHub's own `dismiss_stale_reviews` machinery (no bot exists on our side; they fire asynchronously and re-dismiss re-submissions), with the stacked-PR reviewer SOP and the platform pre-submit guard that enforces it. Amended 2026-12-10 (THI-3548; security review THI-3553): the THI-836 heal sweep gains **review-request detection and auto-registration for both repos** — the discovery-heal amendment at the end of this ADR; the sweep's GitHub write surface grows from zero to one bounded write (`POST /requested_reviewers`)
- **Date:** 2026-10
- **Related:** THI-36 (agents merge, no human in the loop), THI-224 (deploy-credential security review), THI-225 (merge-gate ruling), THI-449 (drill: bot approval submitted, not counted), THI-957 (approve-last rule; Decision 3 delivery wording), THI-1054 (PR sweep), THI-1057 (post-hoc review that surfaced the SoD exception), THI-1074 (named second reviewer for Security-authored PRs), THI-836 (merge-gate heal sweep), THI-1363 / PR #375 (motivating case for the update-merge carve-out), THI-1372 + THI-1374 (the observed void cycle), THI-1375 (update-merge carve-out amendment; this amendment), THI-1377 (security review of the carve-out: APPROVE, F1–F3 applied), THI-1634 (PR #401 review whose verdict surfaced the racing-duplicate anomaly), THI-1641 (verdict-backed approval rule), THI-1988 (suspect-approval audit: PRs #446/#450/#453), THI-1989 (merge-gate hardening spec; this amendment), THI-1991 (Security review of the THI-1989 spec: R1–R3), THI-1997 (amendment implementation PR), THI-2385 (CTO Decision 1: public-repo scope ruling — raw `gh pr merge` + pre-merge coverage verification is the sanctioned public path; the driver stays platform-scoped), THI-2318 (platform rule v2: `scripts/approval-validity.mjs`, Security sign-off THI-2328), THI-2394 (rule-v2 companion + `--verify-pr` standing SOP; this amendment), THI-2627 (sweep checklist that mislabeled BEHIND informational), THI-2633 + PR #508 (stale-approval treadmill evidence: four proven-pure update-merge rounds), THI-2643 (one-shot freeze that landed it in one round), THI-2649 (standing-rule source), THI-2650 (this amendment); Amended 2026-12-04 (identity migration; THI-2214/THI-2216 plan, board direction THI-2758, security reviews THI-2601 + THI-2762): the independent approver migrates from `thingery-review-bot` to the machine user **`thingery-review-machine`** — see the identity-migration amendment at the end of this ADR; THI-3057 + public #556 (commit-id repaint accepted under v1 by the platform driver — the activation trigger), THI-3078 (rule-v2 activation on the public repo; this amendment; platform companion THI-3071 / platform PR #448); THI-2644 (repaint-merge recurrence the gate closes), THI-2645 (the required `gate-coverage` check; this amendment); THI-3548 (discovery-heal amendment spec; this amendment), THI-3553 (Security verdict on the amendment: APPROVED, rulings §9.1–4), THI-3554 (supervised first amended tick), THI-2875 (detection covers both reviewer identities), THI-2482 (comments are not a machine-detection surface; S2 body-pin standard behind D3), THI-3329/THI-3323 (review-queue driver paused 2026-12-07 — the discovery gap this amendment closes), THI-3555 (open consumption gap: registration supply vs 4-hour queue-sweep demand, CEO decision)

## Context

Merged code on `main` builds and runs on the production VPS (`compose up --build`) with
docker-group privileges, which is host root. Until this ADR, branch protection on `main`
required **zero approving reviews**: the only gates between a push and host-root execution
were the automated `verify` and `Secret scan (gitleaks)` checks (THI-224 finding).

Raising the bar is not as simple as turning on "1 approving review". All agent pushes use a
single writable GitHub identity (`isaac1972`), and GitHub forbids self-approval — flipping the
requirement without a second identity would deadlock every merge and break THI-36 (agents
merge without waiting for a human).

## Decision

1. A dedicated reviewer identity, **`thingery-review-bot`**, is the independent approver on
   `thingery/thingery`. It is a **machine user** (GitHub personal account used only for
   automation — an established GitHub pattern) holding a **fine-grained PAT** scoped to
   exactly this repository with exactly one permission: `pull_requests: read & write` —
   enough to read and approve PRs, not enough to push code, touch settings, or see any
   other repository. It is invited as an outside collaborator with Write access (approvals
   require write; write does not grant push-branch rights beyond PRs without a Contents
   permission on the token).

   *Amendment (2026-10-31):* the identity was first implemented as a GitHub App. The live
   drill (THI-449, PR #188) proved the app can submit an `APPROVED` review (review id
   5723597015, `thingery-review-bot[bot]`, 2026-10-31T15:40:33Z), **but GitHub does not
   count GitHub-App approvals toward `required_approving_review_count`** — the PR's
   `reviewDecision` stayed `REVIEW_REQUIRED` and the merge was refused after the flip.
   The flip was rolled back the same minute (count back to 0, verified; see Consequences).
   The same drill rerun with the machine-user PAT is the acceptance test before the gate
   is flipped again.
2. Branch protection on `main` requires **1 approving review**, with
   `dismiss_stale_reviews: true` and `require_last_push_approval: true`. Existing strict
   required checks (`verify`, `Secret scan (gitleaks)`) and `enforce_admins: true` are
   unchanged.
3. The reviewer's credential (the fine-grained PAT) lives as a managed secret granted **only
   to the reviewer role**, delivered into the reviewer agent's runtime as an environment
   variable scoped to reviewer-role runs only (`THINGERY_REVIEW_BOT_PAT`; its value never
   appears in this repo, in logs, or in docs) and never to any PR-authoring agent.
   Reviewer ≠ author is enforced by credential reach: the credential reaches exactly the
   one agent that never pushes code. Security never authors PRs; every author pushes as
   `isaac1972` and cannot reach the reviewer credential.

   *Amendment (2026-11-17, THI-957):* Decision 3 originally required delivery "via an
   access binding — never as an environment variable". The implemented mechanism is
   runtime-scoped env delivery: the managed secret is injected as an environment variable
   into the reviewer role's agent runtime only, so the credential is unreachable from
   any PR-authoring agent's runtime. The security property Decision 3 protects —
   reviewer-only credential reach — is preserved; this amendment aligns the ADR text
   with the mechanism as implemented.

   *Amendment (2026-11-19, THI-1074):* the clause "Security never authors PRs" no longer
   holds. Since the THI-1054 sweep, Security authors remediation PRs for its own review
   findings (first use: PR #339). For those PRs credential reach provides **no
   independence** — the author and the reviewer credential sit in the same role — so the
   bot approval degenerates into a mechanical gate on an already-documented review. The
   compensating control is Decision 6.
4. Merge SOP: author agent opens PR → CI green → Security posts the verdict on the review
   issue, then approves via the bot citing that verdict (Decision 7) → author merges.
   Security remains the mandatory reviewer for the protected paths
   (`db/schema.sql`, `src/tools.ts`, `src/auth.ts`, `src/routes.ts`) and any
   security-sensitive change (THI-36 sign-off rule unchanged).
5. The gate is flipped only after a live drill passes *end to end*: a PR authored by
   `isaac1972` approved by the reviewer identity, the approval **counted** by GitHub
   (`reviewDecision: APPROVED`), and merged through the gate without admin override
   (THI-446). The first App-based drill failed the "counted" step and triggered the
   amendment in Decision 1.
6. **Security-authored PRs require a named second reviewer, in addition to the bot gate
   (added 2026-11-19, THI-1074, CEO decision from the THI-1054 sweep review THI-1057).**

   *Exception record (the use that triggered this rule):* PR thingery/thingery#339
   (merged 2026-11-19) — Security's remediation of its own THI-1057 verdict on the #336
   CSP finding. Security authored the PR and also holds the only reviewer credential, so
   the `thingery-review-bot` approval was a mechanical gate on an already-documented
   review, **not an independent second review**. This was disclosed on the PR ("Separation-
   of-duties disclosure (ADR 0007 exception)" in the description) and in the THI-1057
   verdict, and accepted as a one-time exception by the CEO decision recorded in THI-1074.

   *Rule, effective immediately:* every PR authored by Security must receive, before
   merge, a second review from a **named reviewer — the CTO, or a delegate the CTO
   appoints and names in the PR**. The bot approval alone never suffices for
   Security-authored changes. The named reviewer records their review on the PR (a review
   or an explicit comment naming the exact head SHA, per the approve-last discipline in
   Consequences). Merge SOP for Security-authored PRs becomes: Security authors →
   CI green → bot approval (mechanical gate) → CTO-or-delegate second review at the exact
   head → author merges. The delegate must be a different agent than the author (trivially
   true while only Security authors) and must be named in the PR before merge.

   *Revisit trigger for a dedicated second reviewer:* hiring a second security-capable
   reviewer agent (granting it the same secret, per Consequences) is explicitly deferred
   unless volume grows. Revisit when either (a) Security-authored PRs sustain more than
   ~2 per week over a rolling month, or (b) the named-second-review step delays a
   time-sensitive security remediation more than once in a month — whichever comes
   first.

   *Amendment (2026-11-24, THI-1375): proven-pure update-merge carve-out.* Under strict
   "branches must be up to date" protection, every unrelated merge to `main` forces an
   update-merge push on an open PR, and the settings above void the named review each time —
   even though no byte of the PR patch changed (observed twice in one day on PR #375:
   THI-1372 void → THI-1374 re-review, stale on arrival). Rule: a push replacing the
   approved head `H1` with head `H2` does **not** void the named review if and only if the
   executor posts the following evidence in the PR thread and the named reviewer
   **recomputes** all four checks from git before re-attaching the verdict (posted evidence
   is a claim; the reviewer's independent recomputation is the control):

   1. sha256 of `git diff origin/main...HEAD` is identical at `H1` and `H2` — the PR patch
      is byte-identical although its base moved (three-dot diff, so the base shift itself is
      excluded from the digest);
   2. `git diff H1..H2 -- <PR files>` is empty, scoped to the files of the three-dot diff
      (the unscoped two-dot diff between the heads necessarily contains `main`'s own changes
      and is never empty);
   3. `H2` is a merge commit whose parents are exactly [`H1`, `M`], where `M` is the
      then-current `origin/main` tip (verify: `git merge-base --is-ancestor M origin/main`),
      and `git rev-list H2 ^H1 ^M` = {`H2`} — no commit enters `H2` except through `H1` or
      `M`;
   4. required CI checks green and the bot approval present at `H2` (re-queued by the
      THI-836 sweep if the push dismissed it; since Decision 7 the re-approval cites the
      existing verdict — see Decision 7's re-approval rule).

   Check 3 deliberately excludes commits reachable from `M`: when `main` advanced via a
   merge commit, the naive `H1..H2` form also lists the commits that merge brought in (they
   are unreachable from `H1`) and would false-reject a genuine pure merge — the explicit
   `--is-ancestor` check additionally blocks a fabricated off-`main` second parent
   (security review THI-1377, attack scenario B).

   On proof, the named reviewer re-attaches the verdict at `H2` — a fresh approval or
   comment naming `H2`, postdating the push, citing the proof evidence — **without
   re-reviewing content**. GitHub's mechanical dismissal still fires on the push; the
   carve-out defines when the verdict transfers without content re-review, not GitHub's
   state. If any check fails, or the push is anything other than a merge of `origin/main`
   (new author commit, amend, squash), the review is void as today and a full re-review is
   required. An update-merge that needed conflict resolution is pure only if checks 1–2
   still hold on the resolved result; a resolution that changed any byte of the PR patch is
   not pure. If `main` advances again before merge, the last re-attached verdict becomes the
   new `H1` and the procedure repeats — the proof digests are invariant to further `main`
   advances as long as `origin/main` does not contain the PR's commits (if histories
   entangle, the merge base shifts, the digests diverge, and the carve-out fails closed to a
   full re-review); merging stays approve-last at the final head. Either
   the reviewer or the author may execute the update-merge (first used on PR #375, where the
   reviewer executed it): executing a proven-pure merge involves no content decision, and
   reviewer-executed sequencing closes the THI-957 attachment race outright because the
   reviewer controls push-then-approve. The executor's push is made with the standard
   writable identity exactly like any author push; the reviewer credential itself
   (`pull_requests`-only, Decision 1) structurally cannot push, so Decision 3's
   reviewer-only credential reach is unchanged. Proof obligations are identical for either executor;
   any push failing proof is a merge-gate violation (incident, reported to the THI-1065
   detection control).
7. **Verdict-backed approvals; single-flight review runs (added 2026-11-26, THI-1641;
   origin: the THI-1634 verdict on PR #401).**

   *Motivating anomaly (benign outcome, 2026-11-26):* on PR #401 the `thingery-review-bot`
   approval (review id 6077039430) landed at 15:49:49Z — **before any verdict comment
   existed on review issue THI-1634** (first verdict 15:52:49Z, and it noted the anomaly).
   The evidence (SOP-shaped review body, correct head pinning, reviewer identity ≠ PR
   author) pointed to a duplicate parallel run of the same review task racing the gate, not
   self-approval, and every finding was independently verified — but a flow that lets two
   racing runs hold the review gate also lets a woken duplicate complete and approve with no
   review record at all. Root cause: checkout claims do not serialize across runs of the
   same review task.

   *Rule, effective for bot approvals submitted at or after
   2026-11-27T00:00:00.000Z — the boundary is inclusive, matching the detector
   (THI-1646 F3); earlier approvals grandfathered:*

   - **Verdict-first ordering.** The reviewer posts the verdict on the review issue first;
     the bot approval is submitted only after, and its review body must cite the verdict —
     the review-issue id and the verdict-comment timestamp in the form
     `Verdict: THI-<n> @ <ISO-8601 UTC>` — alongside the pinned head SHA (THI-957).
     The cited timestamp must be written in **Z-form UTC**; offset forms
     (`+01:00`) do not match the detector's citation pattern and are flagged
     `missing` — fail-closed, but the SOP is Z-form.
  - **Re-approvals cite the existing verdict (added 2026-11-26, security review
    THI-1646 F2).** A post-effective mechanical re-approval — the THI-836 heal
    sweep re-queue after a dismissal, or a Decision 6 check-4 bot re-approval at
    a proven-pure update-merge head — cites the verdict that already predates
    it, in the same `Verdict: THI-<n> @ <original verdict UTC>` form (the
    original verdict comment's timestamp, not the re-approval's). No new verdict
    comment is required: the patch is unchanged by definition of those paths,
    and the citation keeps the re-approval inside the evidence chain instead of
    flagging it `missing`. Any content change still requires full re-review and
    a fresh verdict.
   - **Validity.** A bot approval on a gated PR is valid only if the review issue carries a
     verdict comment submitted **at or before** the approval's `submitted_at`. An approval
     with no corresponding verdict — none cited, cited verdict postdating the approval, or
     cited verdict not found on the cited issue — is **suspect: investigate, never
     auto-trusted**. The investigation distinguishes a racing duplicate run (both records
     exist, ordering inverted) from a fabricated approval (no verdict record anywhere); a
     duplicate run's verdict does not retroactively legitimize an earlier approval — the
     approval is re-anchored by an explicit investigation record naming both timestamps and
     the verifying agent. Until then the approval does not count toward the gate: found
     before merge, merge waits; found after merge (detector alert), the THI-1065 remediation
     applies (retroactive review of the merged diff, incident record).
   - **Single-flight per review issue.** One run holds a review issue at a time: the run
     that posts the verdict is the gate holder. A woken duplicate run that observes an
     in-flight review (a live checkout claim or an existing verdict comment on the issue)
     exits without reviewing or approving. If a race produced multiple approvals anyway,
     only the earliest approval backed by a predating verdict is valid; later duplicates are
     re-verifications and must not stack additional approvals — one approval at the pinned
     head is the clean audit record (the practice the THI-1634 primary run followed).
   - **Mechanical detection.** The gate-integrity detector (THI-1065 control, below) flags
     merged PRs whose counted bot approval postdates the effective time and either lacks the
     citation pattern, cites a verdict timestamp later than the approval's own
     `submitted_at`, or carries a citation whose timestamp is regex-valid but unparsable —
     reported as `malformed`, never a crash (THI-1646 F1); a body passes when any of its
     citations is parsable and correctly ordered (dedup marker `gate-verdict-citation pr=<n>`).
     Limits, stated plainly: the detector reads GitHub only; it inspects only each reviewer's
     latest counted approval, so an approval superseded by a later one is invisible to it
     (THI-1646 F4 — the validity rule above, backed by agent audit, governs superseded
     approvals); and it cannot see the review tracker, so citation
     *authenticity* (the cited verdict existing on the cited issue at or before the
     approval) remains an agent-audit control (Security sweep, incident review, any post-hoc
     verification); and GitHub review bodies are editable after submission, so a body read
     at scan time is a claim, the same trust model as the THI-957 head pin. The mechanical
     check is a necessary, not sufficient, condition. It is not a false-positive risk for
     the observed race: the racing PR #401 approval body contained no review-issue reference
     at all.

   *Amendment (2026-11-29, THI-1989; Security review THI-1991, R1–R3 incorporated;
   implementation THI-1997): submission-integrity mandates, effective at the submission
   helper's merge date* (`review-submit.mjs`). Motivating defects, all proven live on
   2026-11-28 (THI-1988 audit): PR #453's approval cited a forward-dated time matching no
   verdict record; PR #446's re-approval dropped the citation line; PR #450 submitted two
   byte-identical approvals 7 s apart. The rules below already existed in prose (the bullets
   above, THI-1646 F2, THI-1653) — the same-day failures prove prose discipline is not
   self-enforcing, so each mandate is an explicit rule here, enforced mechanically by the
   helper or detected by the head-coverage control (Detection control, below).

  - **Read-back citations.** The citation timestamp must be the verdict record's actual
    `createdAt` **read back from the tracker at submission time**; a projected or
    scheduled timestamp is a Decision 7 violation (motivating case: PR #453's approval cited
    a forward-dated time matching no record — the actual verdict comment landed ~30 s
    *after* the approval). The timestamp is never caller-supplied: the helper reads the
    tracker record and copies its `createdAt` verbatim.
  - **Unconditional citation.** The `Verdict: THI-<n> @ <ISO-8601 UTC>` line is
    **unconditional** on every mechanical approval, including re-approvals — THI-1646 F2
    restated as absolute (motivating case: PR #446's re-approval carried prose attribution
    only, while the verdict it relied on existed and predates it). Fresh reviews, mechanical
    re-approvals, heal-sweep re-queues, and Decision 6 check-4 re-approvals are all subject;
    no approval type is exempt.
  - **Pre-submit dedupe.** Before submitting, the reviewer must check the PR's existing
    reviews and abort if a bot APPROVED review already pins the same head; submitting a
    second identical approval at an already-approved head is a **gate violation, not a
    re-verification** (motivating case: PR #450's duplicate reviews 6099604191/6099604580,
    7 s apart).
  - **Helper-mandatory submissions.** Bot approvals must be submitted via the
    `review-submit.mjs` helper; direct REST/curl submission is a violation. The helper is
    the mechanical choke point for the mandates above — head verification, verdict
    read-back, dedupe, and final-body assembly all run inside it, and none of the inputs is
    caller-trusted.
  - **Live-head rule (Security R1).** A submission must pin the PR's **live head at
    submission time**: the helper verifies `--head` against the PR's current `head.sha`
    (fetched read-only at submission) and aborts on mismatch. Pinning any other SHA —
    stale, projected, or copied from elsewhere — is a Decision 7 violation. The residual
    check-then-POST race is caught by the detector's head-coverage check (Detection
    control, below; defense in depth, accepted by Security).
  - **Citation-copy binding (Security R2).** A citation copied from a prior review is valid
    only from a review of the **same PR, same head, APPROVED state, bot author**
    (`thingery-review-bot`); the helper verifies this binding before copying the `Verdict:`
    line byte-exact (THI-1653). A cross-head or cross-PR copy is the #450
    subject-mismatch laundering class and is mechanically impossible through the helper.
  - **Verdict-record format.** Verdict records must carry a **head pin** (the THI-1949
    record shape), so the helper's verdict-subject check (R3) is always evaluable; until
    the runbook mandate lands, a pin-less record degrades that check to advisory and the
    helper prints an explicit `no head pin in record` notice.

## Alternatives considered

- **Do nothing (0 reviews, rely on CI + gitleaks):** rejected — automated-only gating for code
  that becomes host root on prod was the core THI-224 finding.
- **Human approvals (keep count at 1, wait for the owner):** rejected — reintroduces a human
  into every merge loop, which THI-36 removed deliberately; agent throughput would collapse.
- **GitHub App as reviewer (first implementation):** rejected by drill evidence — the app
  submits reviews fine, but GitHub does not count app approvals toward required reviews
  (observed on PR #188, 2026-10-31), so the gate would rely on admin-override merges and
  re-create the deadlock it exists to prevent.
- **CODEOWNERS + `require_code_owner_reviews`:** rejected — GitHub Apps cannot satisfy code-
  owner requirements, and every author is the same identity anyway; it would re-create the
  deadlock.
- **Second personal PAT from the owner (`isaac1972`):** rejected — GitHub blocks
  self-approval by the PR author identity regardless of token.
- **Classic PAT on the machine user:** rejected in favor of the fine-grained PAT — classic
  repo-scoped PATs grant contents write (code push) as a bundle; fine-grained can be limited
  to `pull_requests` only, which preserves "reviewer can approve but never push".

## Consequences

- Every merge now needs one bot-delivered approval, so Security review capacity is on the
  merge critical path; a second reviewer agent can be hired later and granted the same secret
  without touching GitHub.
- **Security-authored PRs (2026-11-19, THI-1074):** the named second reviewer (CTO or
  delegate, Decision 6) puts CTO review capacity on the merge critical path for those PRs
  only. This is the accepted cost of deferring the hire; the revisit trigger is named in
  Decision 6.
- `dismiss_stale_reviews` + `require_last_push_approval` mean a push after approval invalidates
  it: approve last, merge immediately; re-approve after any new push — except a proven-pure
  update-merge (Decision 6 carve-out, THI-1375), which re-attaches the existing verdict without
  content re-review.
- **Dismissed-approval heal sweep (2026-11-21, THI-836):** the settings above dismiss the bot
  approval on any push to an approved PR, but nothing re-created the review task, so an approved PR
  could strand at `REVIEW_REQUIRED` until someone noticed (PR #279 stranded ~3 h on 2026-11-15;
  THI-834/835). A **Security-owned scheduled sweep (approximately hourly)** now detects open PRs
  stranded at `REVIEW_REQUIRED` with a dismissed bot review and re-queues the mechanical
  re-approval **only when the PR patch is byte-identical to the dismissed verdict's head** (the
  THI-835 equivalence procedure). Any change to the diff requires full re-review — the sweep never
  mechanically approves a changed diff. The sweep is read-only on GitHub: it never approves and
  never merges (amended 2026-12-10, THI-3548: one bounded write added — review-request
  registration, never approve/merge/dismiss; see the discovery-heal amendment at the end of
  this ADR). Approval still happens only through the reviewer-role task flow (Decision 3), and
  merging stays with the author. The sweep's equivalence predicate is authorship-agnostic: it
  checks patch byte-identity only, never who executed an update-merge (THI-1375), so it already
  covers reviewer-executed proven-pure update-merges without modification. Since Decision 7
  (2026-11-26, THI-1646 F2), sweep-queued re-approvals cite the verdict that predates them
  (`Verdict: THI-<n> @ <original verdict UTC>`); an uncited post-effective re-approval would
  be flagged `missing` by the detector, which is the false-positive stream this annotation
  prevents.
- **Update-merge churn (2026-11-24, THI-1375):** strict up-to-date protection plus
  dismiss-on-push means every unrelated `main` advance voids open named reviews even on
  byte-identical patches (twice in one day on PR #375). The Decision-6 carve-out keeps the
  gate's strength — content can never change under a surviving verdict, because checks 1–2 bind
  every byte of the patch — while removing the full re-review loop. GitHub settings are
  unchanged: dismissals still fire mechanically; the carve-out governs the re-attachment SOP,
  not GitHub's state machine.
- **Gated-PR-first merge order (2026-12-04, THI-2649):** while a PR is under an active
  bot-approval merge gate — a decisional verdict pinned to a specific head — other merges into
  `main` hold until it lands. Strict up-to-date protection makes any `main` advance during a
  gated PR's CI window stale-on-arrival: the carve-out survives the verdict, but the merge is
  still refused until the update-merge round-trips (PR #508 needed four proven-pure rounds,
  ~100 minutes, because unscheduled `main`-side merges landed inside its CI windows; an
  authorized freeze window landed it in one). Default ordering for all merges into `main`; an
  explicitly authorized freeze window (e.g. the THI-2643 one-shot freeze for PR #508)
  supersedes it. Ordering discipline only — it changes no GitHub setting and adds no review
  requirement.
- **`mergeStateStatus: BEHIND` is blocking under strict up-to-date protection (2026-12-04,
  THI-2649):** sweep and merge checklists must treat BEHIND as a **blocking** state, not
  informational — branch protection requires the branch to be up to date with `main`, so GitHub
  refuses the merge attempt outright (the THI-2627 sweep checklist labeled BEHIND informational
  and cost one refused merge cycle). Actionable form: on BEHIND, run the update-merge first,
  then re-run `scripts/check-merge-gate.mjs --verify-pr <n>` at the refreshed head and merge
  only on a passing verdict.
- **Approve-last discipline (2026-11-17, PR #316, THI-957):** a push landing *before* the
  approval is submitted is caught by neither setting — GitHub attaches the approval to
  the new head with **no dismissal event** (`dismiss_stale_reviews` only reacts to pushes
  after approval), and `require_last_push_approval` checks submission time, not
  verification time. Observed live: an approval whose verification record named `0941cc2`
  was silently covering head `c6c5b47`. Discipline: push branch updates *before*
  requesting approval; never push between approval and merge; approvers pin and check
  the exact head SHA — a mismatch between a review body's verified SHA and the review's
  `commit_id` invalidates the approval (re-request review).
- **Verdict-backed approvals (2026-11-26, THI-1641):** the review issue becomes part of the
  merge-gate evidence chain — a PR whose review issue carries no verdict at or before the
  approval time has, by rule, no valid approval. Cost: reviewers sequence verdict → approval
  (two writes in a fixed order instead of either order); benefit: an approval can no longer
  exist without a review record, a racing duplicate run's approval is flagged mechanically
  (missing or inverted citation) and procedurally (validity rule), and every approval is
  traceable to the human-readable verdict behind it.
- Compromise of the PAT allows *approval* of PRs on this one repo only — no code write
  (fine-grained token carries only `pull_requests`). Response: revoke the token in the
  machine user's developer settings (instant), remove the collaborator if needed, generate a
  new token, rotate the stored secret. Expiry is at most one year; rotate before then.
- The gate flip is reversible (`required_approving_review_count: 0`) — exercised for real on
  2026-10-31 when the App drill failed the "counted" test; rollback was verified within the
  same minute. This is the documented un-wedge for any future gate failure.

## Amendment evidence (appended 2026-11-24, THI-1375)

Motivating case, recomputed from git on 2026-11-24: PR thingery/thingery#375 (THI-1363,
Security-authored, merged as `c519e7f`). Sequence: the named second review was voided at its
head (THI-1372) → re-review issued at `6c18b68` (THI-1374), already stale on arrival after
unrelated docs-only merges landed on `main` → the reviewer executed the update-merge itself,
producing head `9ba70f5` with parents exactly [`6c18b68`, `4d039e8` (then-`main` tip)],
`git rev-list 6c18b68..9ba70f5` = {`9ba70f5`, `4d039e8`}, sha256 of
`git diff origin/main...HEAD` identical at both heads
(`712b4189b432d30c9cd351fd71381a2b55c897d4870402d90e5ff04618b433f7`), and
`git diff 6c18b68 9ba70f5 -- .dockerignore .gitignore docs/security.md` empty. The literal
`H1..H2` rev-list form sufficed on that day only because both `main` advances were
squash-style single-parent commits — exactly why the rule text uses the shape-agnostic
`H2 ^H1 ^M` form (THI-1377, scenario B). The reviewer approved at `9ba70f5` — the
named-review APPROVE comment of 2026-11-24T14:41:03Z naming `9ba70f5` is the verifiable
approve-last record — and the PR merged through the gate. sha256 of what actually landed on
`main` (`git diff 4d039e8..c519e7f`) equals the proven digest: what landed is byte-for-byte
what was approved. Evidence-hygiene note (THI-1377): the bot approval's API record shows
`submitted_at` 13:52:23Z while attached to `9ba70f5`, a commit created 14:37:23Z — internally
inconsistent GitHub-side bookkeeping, consistent with a dismiss/re-approve path; the merge
passed live `require_last_push_approval` enforcement and the THI-1065 gate-integrity detector
raised no alert, so the named-review comment remains the authoritative approve-last evidence.
Without the carve-out this cycle repeats on every `main` advance; with it, the second
void would have been a mechanical re-attachment.

Open questions from THI-1375, decided here: (1) the THI-836 sweep needs no change — its
re-queue predicate is content-based (the THI-835 byte-identity procedure) and covers
reviewer-executed update-merges unchanged; distinguishing executor identity was rejected
(zero security gain, extra state). (2) Proof automation deferred, not adopted: a CI check can
only attest digests it computes at push time — equality still needs the executor-supplied
pre-push baseline, so automation adds convenience, not trust; the binding control is the
named reviewer's independent recomputation. Revisit when proven-pure update-merges sustain
≥5 per rolling week, or after any disputed or fabricated-evidence incident.

## Implementation record (2026-11-06, appended by the gate's own acceptance drill)

This PR is the Decision-5 acceptance test: it is authored by `isaac1972`, approved by the
reviewer identity before merge, and merged through the 1-review gate with no admin
override. Record at merge time:

- **Machine user live:** `thingery-review-bot` (type `User`) created 2026-11-06; Write
  outside-collaborator on `thingery/thingery` accepted 2026-11-06 (verified via the
  collaborator API: `permission: write`).
- **Reviewer credential live:** fine-grained PAT `thingery-review-approver` per Decision 1
  (repo-scoped to `thingery/thingery`, sole permission `pull_requests: read & write`),
  stored as a named managed secret, granted to the reviewer role only
  (Decision 3). The approving review on this PR is submitted with it.
- **Gate live:** `main` flipped per Decision 2 (`required_approving_review_count: 1`,
  `dismiss_stale_reviews: true`, `require_last_push_approval: true`; checks and
  `enforce_admins` untouched), verified by GET after the flip. Rollback remains
  `required_approving_review_count: 0` (Consequences).

If this PR is still open, the drill has not completed: the record above is then prospective
and the blocking step is named in the PR discussion.

## Detection control (appended 2026-11, THI-1065)

The baseline above is enforced by GitHub settings, but owners can flip it off and back on,
so a scheduled detector also watches it: `.github/workflows/gate-integrity.yml` (every
30 minutes and on pushes to `main`) runs `scripts/check-merge-gate.mjs`, which flags merges
to `main` with zero approvals valid at merge time and any drift from the Decision-2 baseline
onto a dedicated `Merge-gate integrity alerts` issue. The incremental window starts at the
last successful workflow run (24h fallback): a `--dry-run` over the default window still
completes successfully, so it advances that watermark without writing findings — anything
found in it will not be re-reported. Use `--from/--to` for previews and backfills; those
windows are non-persisting by definition. Since 2026-11-26 (Decision 7, THI-1641) the
detector also checks verdict citations: a counted `thingery-review-bot` approval submitted
after the Decision-7 effective time must carry `Verdict: THI-<n> @ <ISO-8601 UTC>` in its
body with the cited timestamp not postdating the approval; violations are reported on the
tracking issue alongside zero-valid-approval merges, deduplicated by their own marker. The
tracker-side half of the check (the cited verdict existing, at or before the approval) is
not automatable GitHub-side and stays an agent-audit control.

Since 2026-11-29 (THI-1989, head-coverage control) the detector also checks **head coverage
from body-pinned SHAs**: coverage of a merged head is computed from the SHAs pinned in
pre-merge decisional bot-review **bodies**, not from review `commit_id` — GitHub repaints
`commit_id` to the current head on branch update (proven on PR #450, where both reviews'
REST `commit_id` read a head authored 42 minutes after submission), so it is not forensic
evidence. Pin extraction anchors on the exact canonical `Head <sha> pinned.` line, with
loose 7–40-hex extraction as fallback for legacy bodies (THI-957 pin discipline); loose
extraction widens an echoed-content spoofing surface — review bodies are claims, the same
trust model as the THI-957 head pin, so the detector is monitoring, not prevention. An
`uncovered` finding (approvals exist, none pins the merged head — the #450 signature) names
the pinned SHAs vs the merged head, notes **GitHub's staleness blind spot on base-sync
pushes** — `dismiss_stale_reviews`/`require_last_push_approval` key on PR-diff change, not
raw head movement, so a content-neutral base sync fires neither (observed: PR #446's
dismissal 11 s after a content push vs PR #450's un-dismissed main-side-only sync) — and
carries the THI-1065 remediation (retroactive review of the merged diff, incident record).
A post-effective bot approval with no parsable pin at all is `unpinned` (fail-closed:
evidence chain broken, suspect per the Decision 7 validity rule).

Since 2026-12-03 (THI-2394, rule-v2 companion) the detector additionally carries the
**public-repo mirror of platform's rule v2** (THI-2318 `scripts/approval-validity.mjs`,
Security sign-off THI-2328 — re-implemented, never imported across repos): for merges at
or after the `RULE_V2_SINCE` watermark, a counted approval — **bot and human** — must
additionally postdate the earliest check-run timestamp on the recorded head (server-side
push evidence; the API exposes `started_at`, see the mirror's `earliestCheckRunAt` field
note), and bot approvals keep the THI-1989 pin requirement under the platform
maximal-hex-token matcher (12–40 hex, token-boundary aware); human approvals accept
`commit_id` == head ("approval postdating the last push with commit_id == live head",
the THI-2385 coaching rule). The incident shape of 2026-12-01 (pre-rewrite approvals
whose `commit_id` GitHub repainted onto the rewritten head — #461/#485/#488, THI-2385)
refuses under S1 even though the repainted `commit_id` matches the merged head.
**Activation is coordinated, never unilateral**: the watermark stays `null` — every
merge keeps its v1 verdict — until the same gated change that flips platform's
`RULE_V2_SINCE` (THI-2318 step 4: rewrite drills → desync runbook → watermark → CEO
activation sign-off); pre-watermark merges are never retro-flagged (expand-contract).
The detector also emits a **desync finding** (S0-equivalent of the platform driver's
exit-7 guard, mirrored per THI-2385): a merge whose merge commit's second parent differs
from the PR's recorded `head.sha` — the pull-ref staleness signature (dropped for 3 of 5
THI-2318 incident pushes) — meaning the merge shipped an input the PR's reviews may
never have covered; remediation follows the THI-1065 pattern plus a **retro purity
attestation** where the hop delta is claimed content-neutral (the THI-2349 `f2e82f50`
pattern, recorded on the owning verdict task per THI-2385).

THI-2385's scope ruling makes pre-merge coverage verification the sanctioned public-repo
path for every merge, driver or raw `gh`. The mechanical step is **standing SOP**:

> Before merging any PR, run `node scripts/check-merge-gate.mjs --verify-pr <n>` and
> merge only on a passing verdict (exit 0 — it prints the exact head to pin with
> `--match-head-commit`); after any force-push or base-sync push, request fresh review —
> `mergeStateStatus` CLEAN and the displayed `commit_id` are not coverage proof.

`--verify-pr` refuses (exit 3/5/7) with the failed check and observed values per
reviewer; `--rule-v2-since <iso>` runs the rule-v2 semantics before the coordinated flip
for drills only (verify-only, strengthen-only — the retrospective detector has no
override, so drills can never retro-flag history).

## Amendment 2026-12-04 — reviewer identity migration to `thingery-review-machine` (THI-2214 / THI-2216)

Security found the original reviewer credential orphaned (THI-2214: the identity's mailbox
is unrecoverable, so its PAT can never be rotated or re-minted — at expiry or on suspected
compromise, bot approvals on this repo break with no recovery path). The approved
migration plan (THI-2216 rev `9ae1e9f2`, Security APPROVE with conditions in THI-2601,
board sign-off on THI-2214) was re-scoped by board direction (THI-2758) to consolidate on
ONE machine identity for both
repos. THI-2762 is the Security verdict admitting the replacement credential (execution
sign-off recorded on THI-2214).

- **New independent approver (replaces Decision 1's identity, same properties):** machine
  user **`thingery-review-machine`**, Write collaborator on `thingery/thingery` (also
  triage on the private platform repo — no push there). Dedicated automation-only
  identity; its approvals count under `required_approving_review_count`; no push-branch
  rights.
- **Credential restated (supersedes Decision 1's fine-grained-PAT wording and fixes the
  `docs/security.md` permission-wording discrepancy):** one **classic PAT**, OAuth scope
  exactly `repo` (the minimum classic scope containing PR read/write), no expiry, held
  solely by the Security agent (managed secret `thingery-review-machine-PAT`; the value
  never appears in this repo, logs, or docs). Blast radius is bounded by the account's
  collaborator grants (public write, platform triage), the platform repo's lack of push,
  and this repo's protected `main`. Compensating controls (THI-2762): single-agent
  custody, quarterly rotation/revocation drill written into the retirement runbook,
  board-held password/2FA recovery.
- **Custody rule unchanged (Decision 3 property preserved):** the reviewer credential
  reaches exactly the Security role; PR-authoring agents never hold it. Reviewer ≠ author
  still holds by credential reach.
- **Detection allowlist:** `BOT_REVIEWER_LOGINS` in `scripts/check-merge-gate.mjs` and
  `scripts/check-merge-freeze.mjs` gains `thingery-review-machine` first (this PR), and
  drops `thingery-review-bot` in a follow-up replace PR once the new identity has proven
  a counted, gate-passing approval — the two-PR variant B ("prove-new-before-remove-old"):
  no approvals gap, and the integrity tracking issue stays clean (no false
  zero-valid-approval finding on the intermediate state). The legacy
  `thingery-review-bot[bot]` App entry stays in the set, inert (exact-match set
  semantics; THI-449 proved App approvals never count).
- **Old identity retirement:** after the new identity passes the full probe suite
  (V1–V4, THI-2608), the orphaned PAT is revoked and the `thingery-review-bot` seat is
  removed (board runbook, THI-2609). The old GitHub account itself lingers as an
  accessless shell (its mailbox is unrecoverable, so the account cannot be deleted) —
  residual risk is name-squat only. Historical records (drill narratives, attribution
  comments, this ADR's earlier amendments and its title) keep the old name
  intentionally; this amendment, not a rewrite, is the record of the change.

### Amendment — reviewer-identity retirement + historical-approval grandfather (2026-12-04, THI-2774)

The previous amendment's follow-up landed (#522, merged 2026-12-04T20:10:14Z): the
`thingery-review-bot` login left the ACTIVE gate/freeze reviewer sets and
`thingery-review-machine` is the sole mechanical reviewer. The account itself cannot be
deleted (mailbox unrecoverable), so the retired identity lingers as an accessless shell.

**Problem.** Two gaps surfaced once the login left the active sets:

1. Retrospective falsification of history. The merged-PR reconstruction
   (`scripts/check-merge-gate.mjs` scan, and any deploy-gate rerun on the platform) keys
   validity on TODAY's active set. Without further handling, every pre-cutover merge
   approved by `thingery-review-bot` — including #520, merged 2026-12-04T15:18:19Z the
   same day — becomes a false zero-valid-approval violation on the next backfill.
2. Silent fall-through on live gates. With the login absent from both the active and any
   historical set, `approvalCounts` routes a retired-login approval down the HUMAN
   commit_id rule. Observed live: `verify-pr` on #523 reports `PROVEN` on main via the
   retired login's commit-pinned approval — a retired credential satisfying a live gate.

**Decision (append-only):**

1. **Retirement watermarks + merge-time scoping.** `scripts/check-merge-gate.mjs` gains
   `RETIRED_REVIEWER_LOGINS = {"thingery-review-bot"}`, `RETIRED_SINCE =
   "2026-12-04T20:10:14Z"` (the #522 merge instant), and
   `isDecisionalReviewer(login, mergedMs)`: active logins are decisional always; a
   retired login is decisional only for a PROVEN pre-as-of merge (unknown merge times
   fail closed). Judged by the rule live at merge time — the HEAD_COVERAGE /
   RULE_V2_SINCE watermark precedent: grandfathered reviews pass the SAME validity
   chain (attachment, body pin per their own `submitted_at` vs
   `HEAD_COVERAGE_EFFECTIVE_MS`, citations per `VERDICT_CITATION_EFFECTIVE_MS`,
   supersede), never a relaxed one.
2. **Grandfather is retrospective-only.** Pre-merge paths never grandfather:
   `verifyPullRequest` (open PRs) and the platform merge driver evaluate with the
   CURRENT time, so a retired identity never satisfies a live gate — after the cutover,
   coverage must come from `thingery-review-machine`. On merges at/after RETIRED_SINCE a
   retired-identity approval counts as nothing AND is itself an anomaly: it surfaces as
   a citation-family finding (`kind: "retired-identity"`, naming the login) so a
   post-as-of approval by the retired credential (or a name-squatter) can never be
   silent.
3. **Active sets stay byte-identical.** The gate/freeze active sets
   (`[thingery-review-machine, thingery-review-bot[bot]]`) are untouched — the inert
   `[bot]` App entry stays (THI-449 exact-match semantics); the retired set lives only
   in `check-merge-gate.mjs`. The platform mirror (`approval-validity.mjs` +
   `.github/scripts/deploy_gate_rule.py`, lockstep per THI-2318) applies the same
   retirement/grandfather to the deploy gate.

**Evidence.** #520-shaped dry run: pre-as-of (merged_at 15:18:19Z) → 1 valid approval,
zero violations; the same review counterfactually merged at/after the cutover → 0 valid
+ `retired-identity` anomaly. Live `verify-pr` before/after on #523: `PROVEN` (hole) →
`REFUSED` (correct). Regression tests cover both repos' gates and the byte-identical
active-set invariant.

**Rejected alternatives:**

- **(i) Rewrite historical records to the new identity** (scrub/rename
  `thingery-review-bot` across docs, drill narratives, this ADR). Falsifies the audit
  trail and violates the append-only convention this amendment itself follows; the old
  name in records is the honest history.
- **(ii) Keep the retired login decisional for all history** (no retirement in the
  reconstruction; grandfather everything). The retired credential would remain a valid
  decisional path forever — precisely what retirement must end — and a name-squatter
  approving under the lookalike login would count indefinitely, with no post-cutover
  signal at all.
- **(iii) Hard-retro: treat retired-identity approvals as never-counted, even pre-as-of**
  (erase them from history). Falsifies the merge-time record in the other direction:
  every pre-cutover `thingery-review-bot` merge, including #520's properly gated
  approval, becomes a false zero-valid-approval incident — recreating the problem this
  amendment exists to prevent.

## Amendment 2026-12-06 — rule v2 activation on the public repo (THI-3078)

This amendment supersedes the dormant-watermark posture recorded in the THI-2394
amendment. The gated activation sequence it prescribed (drills → desync-runbook →
watermark → Security review + CEO sign-off) is complete; this records the final step.

**Trigger.** Incident THI-3057 (public #556, 2026-12-06Z): a force-push rewrote a PR
head and GitHub repainted the approval's `commit_id` onto the new head; the merge was
accepted under the v1 attachment rule, where the v2 S2 body-pin requirement alone would
have refused. Outcome benign, class live. The platform-side activation (THI-3071,
platform PR #448, merged 2026-12-06T05:33:32Z) closed the driven-merge path; this
amendment activates the public detector — the last place rule v2 was inactive.

**Decision.** The public detector's dormant watermark is set:
`RULE_V2_SINCE = "2026-12-06T12:00:00Z"` — the same declared instant the platform flip
declared. From the instant, merges AT/AFTER it (inclusive `>=`) are judged by rule v2
(S1 freshness, S2 body pin, human attachment, S0 desync); merges BEFORE it keep the v1
verdict they ran under. One activation instant across both repos — already
Security-reviewed and CEO-signed on the platform change.

**Declared-instant rationale (same as platform THI-3071).** The exact merge instant is
unknowable pre-merge, and a branch-push instant would retro-judge v1-run merges in the
sign-off window — both rejected. Merges into `main` were held while this gated flip PR
was open (gated-PR-first merge order, 2026-12-04 amendment), so no merge lands between
the instant and the flip.

**Companion change, same gated PR (the THI-2774 flip note, satisfied):**
`v2ApprovalVerdict` now scopes the identity path by merge time — a retired identity
counts as nothing at/after `RETIRED_SINCE` (inclusive) and never satisfies an open-PR
`--verify-pr` gate (no merge time → fail closed); proven pre-as-of merges take the bot
pin path. The `--verify-pr` drill override is clamped strengthen-only: it may move the
boundary earlier than the production watermark, never later.

**Tests.** Production-default boundary cases (pre / exactly-at / post watermark) in
`scripts/check-merge-gate.test.mjs`; activation-constant, verify-pr default-mode (exit 0
with check runs; S1-stale refusal with no drill flag), and retired-identity merge-time
scoping coverage in `tests/check-merge-gate-rule-v2.test.ts`.

**Rollback (gated).** Re-null `RULE_V2_SINCE` in a gated change with the same Security +
CEO sign-off bar; v1 judging resumes for later merges; recorded history untouched.

**Rejected alternatives:**

- **(i) A public-only later instant.** Two activation boundaries for one rule;
  desync-prone and buys nothing — the platform instant was still in the future at
  authoring time and already signed.
- **(ii) Activating without the retired-identity scoping.** A post-watermark
  retired-identity approval could ride the human `commit_id` path — reopening the
  THI-2774 hole under the stricter rule.
- **(iii) Keeping the watermark dormant pending more drills.** Drills were complete
  (THI-2394) and THI-3057 demonstrated the v1 blind spot live; dormancy leaves the
  known-open class ungated on every future merge.

## Amendment 2026-12-09 — mechanical pre-merge coverage gate, the required `gate-coverage` check (THI-2645)

**Context.** The THI-2394 standing SOP ("run `--verify-pr <n>` before every merge") is
agent discipline, and the repaint-merge incidents (an approval whose body pin names a
superseded head while `reviewDecision` reads APPROVED; THI-2644 was the third
recurrence in four days) showed discipline failing in practice. A verdict an agent
must remember to run is not a control; Complete Mediation and Economy of Mechanism
both point at making GitHub itself refuse the uncovered merge.

**Decision.** The same verdict becomes a **required status check**:

- `.github/workflows/gate-coverage.yml` runs `scripts/check-merge-gate.mjs --verify-pr
  <n> --verbose` as a required check named `gate-coverage` on every PR to `main`.
  Triggers: `opened`/`synchronize`/`reopened` on the PR, plus `pull_request_review`
  `submitted`/`dismissed` — an approval never pushes a commit, so without the review
  events a fresh approval at the head could never turn a stale red check green; a
  dismissal re-runs the gate and must go red (fail-closed).
- The job is green only on script exit 0 (coverage proven at the live head); any refusal
  (exit 3 no coverage / 5 not open-to-main / 7 S0 pull-ref desync / 2 operational error)
  fails the check with the script's verdict line as the annotation, naming the exact
  missing coverage.
- The verdict semantics are whatever `--verify-pr` enforces by default — since the
  rule-v2 activation (2026-12-06 amendment) that is rule v2 (S0 desync, S1 freshness
  from tip check-runs via `actions: read`, S2 body pin; retired identities never
  satisfy a live gate). The check has no override flags: it cannot be weakened without
  editing the workflow, and any workflow edit is itself a protected-path CI change.
- **Merge SOP addition:** merges proceed only at a head where `gate-coverage` is green.
  Until the required check is observed green in production, the merging agent
  additionally quotes the `gate-integrity: PROVEN` line in the merge record (the
  pre-merge check and the retrospective detector are independent controls; the quote
  proves the agent looked at the same verdict the check saw).
- Branch protection is unchanged apart from adding the required check: approving count
  1, `dismiss_stale_reviews`, `require_last_push_approval`, and `enforce_admins` all
  stand. The retrospective detector (`gate-integrity.yml`) remains the defense-in-depth
  backstop: it audits merges after the fact and catches shapes the pre-merge check
  cannot (admin overrides, protection flips between runs).
- Races are fail-closed by construction: check runs key to the event's head SHA, every
  head change triggers a fresh run, and a green run at head A never licenses a merge of
  head B (any push voids the verdict — `dismiss_stale_reviews` plus
  `require_last_push_approval` handle the approval side; the check re-runs at the new
  head and must go green again).

**Blast radius.** Registry-listed installs and npm self-hosters: none — repo-ops
tooling only, no shipped-code change. Live merges: every PR to `main` now needs
coverage mechanically proven at the exact head before GitHub accepts the merge;
PRs already open gain the check on their next synchronize/review event. The `actions:
read` grant is read-only and scoped to this repo's checks.

**Rollback.** Remove `gate-coverage` from required status checks (owner-scope, out-of-band,
recorded) — the standing THI-2394 SOP resumes as the sole pre-merge control; deleting the
workflow file is a further, separately-reviewed CI change. No schema, no history rewrite.

**Rejected alternatives.**

- **(i) The status quo (SOP discipline alone)** — rejected: it failed three times in
  four days (THI-2373, THI-2644, and the #508 treadmill); a rule agents must remember
  is exactly the gap this closes.
- **(ii) A re-run-on-merge wrapper around `gh pr merge`** — rejected: it binds only
  agents that call the wrapper; a required status check is enforced by GitHub on every
  merge path, including raw `gh pr merge` and any future tooling.
- **(iii) Enforcing in the review driver only (platform-side)** — rejected: the public
  repo accepts merges from multiple identities and paths; enforcement must live where
  the merge happens, on the repo itself (Complete Mediation).

**Detector note (same change).** When branch protection is unreadable, the
`gate-integrity` alert body now states the known limitation instead of a bare 403: the
Actions `GITHUB_TOKEN` cannot hold the `administration` scope, so the detector cannot
verify its own protection baseline — the baseline is verified owner-scope out-of-band
(THI-1061 pattern). Unit-tested.
---

## Amendment 2026-12-09 (THI-3455): native merge-base dismissal — what it is, what it is not, and the stacked-PR SOP

**Finding.** Security's THI-3453 machine review of stacked PR #595 recorded a valid,
head-pinned machine APPROVED review (head `cfdc0598`, submitted 12:32:40Z) dismissed four
seconds later by actor `isaac1972` with the message "The merge-base changed after
approval." — with no push to the PR branch and no `main` movement in the window. The
hypothesis was a merge-base state in our dismissal automation keyed too broadly (across
PRs, polluted by the stacked base PR #593's own dismissal history).

**Inspection verdict (DevOps, THI-3455): there is no dismissal automation.** The public
repo carries zero webhooks; no script, workflow, or driver in either repo dismisses a
review (`merge-pr.mjs` and `gate-integrity` only read reviews; `review-submit.mjs` only
submits). The dismissals are GitHub's own `dismiss_stale_reviews` on the `main` branch
protection (Decision 2 baseline). Actor attribution is GitHub's, to the branch-protection
owner (`isaac1972`): PR #593's push-triggered dismissals the same morning (11:46:18Z,
12:12Z window after real branch pushes) show the same actor with `dismissalMessage:
null`, while base-advance dismissals carry the native message instead — one machinery,
two message shapes. The hypothesis is refuted; there is no state of ours to re-key.

**Documented native behavior (evidence from PR #595, 2026-12-09):**

- **Trigger.** A base-branch advance past the PR's merge-base changes the PR's effective
  diff, and `dismiss_stale_reviews` dismisses its approvals — even though the pinned head
  commit never moved. This is **freshness enforcement, not content invalidation**.
- **Asynchronous.** Dismissals are delayed background jobs, not real-time checks: #593
  merged 12:26:33Z (moving #595's merge-base `929e3ae`→`70a50ef2`), approval #1 was
  submitted 12:32:40Z — six minutes AFTER the move — and was still dismissed at 12:32:44Z
  by the pending base-advance processing; the re-submitted approval #2 (same pinned head,
  12:37:06Z) was dismissed too, at 12:47:51Z. Zero head or `main` movement in either
  window. Re-submissions do not stick until the branch is updated onto the new base —
  which also refutes the finding's state-refresh-on-processing inference.
- **`mergeable_state` blind spot (REST only).** The PR's REST `mergeable_state` reported
  `blocked` (branch-protection precedence) the whole time it was stale — `behind` never
  surfaced there. The GraphQL `mergeStateStatus` field is less blind: during the THI-3459
  live-fire replay it read `BEHIND` for exactly the stale window. It stays a blunt signal
  (`BLOCKED` is overloaded by failed checks and missing reviews), so our tooling keys on
  the compare endpoint (`behind_by`), which also names the remediation target.
- **Futility under the full baseline.** With strict up-to-date status checks, an approval
  submitted while behind cannot merge anyway; the required branch update is a push, and
  `require_last_push_approval` dismisses the approval again. Under the Decision 2 baseline
  such submissions are void by construction.
- **Live-fire confirmation (THI-3459, same day).** The SOP was replayed under production
  load: a machine review re-submitted at the pinned stale head `cfdc0598` was dismissed in
  105 s; a parallel submission on the same head died in 3 s; four dismissals total with
  shrinking kill-latency — dismissals continue until the branch is updated. Executing the
  SOP (head-guarded update-branch onto the new base `75274c8`, patch-id byte-identity
  check on the moved diff, CI green, fresh verdict record) yielded an approval at the
  post-update head that stood clean through the next sweep with zero dismissals. The
  update-branch step is gate-mandatory under strict up-to-date checks, not advisory.

**Decision (intended-behavior documentation, per the THI-3455 fork).** The gate config is
unchanged: `dismiss_stale_reviews` stays (weakening it is a Decision 2 contract change,
not taken here). The stacked-PR reviewer SOP is: **update the branch onto the new base
first, wait for CI, then submit the machine review on the post-update head** — the
approve-last rule applied to base advances. The dismissed-approval heal sweep (THI-836)
correctly declines these rescues: the merge-base move changed the patch, so the
byte-identity equivalence predicate fails and a full machine re-review is required —
stranded stacked PRs are re-reviewed, not swept. The platform submission helper
(`review-submit.mjs`) now enforces the ordering mechanically: a pre-submit merge-base
staleness guard (compare `behind_by > 0` → refusal with the remediation above) with pure
and driver-level self-tests encoding the stacked-PR pattern (base merges between PR open
and approval submission; fixture grounded on the #595 evidence), so the first submission
of a stale review is refused instead of surviving to be natively dismissed. The
post-hoc detector needs no change: it audits merged PRs only, and the re-approved head
that eventually merges is judged on its own validity (rule v2), not on the dismissal
noise it survived.

**Rejected alternatives:**

- **(i) Disabling `dismiss_stale_reviews` or exempting stacked PRs.** Weakens the
  Decision 2 baseline for the whole repo to save one round-trip on a pattern the new
  pre-submit guard now prevents at the source.
- **(ii) Keying our tooling on `mergeable_state`.** The `blocked`/`behind` shadowing
  makes it both over- and under-inclusive; the compare endpoint is the usable signal.
- **(iii) Teaching the heal sweep to rescue changed-diff dismissals.** Would mechanically
  re-approve a diff the verdict never covered — exactly what THI-836 forbids.

## Amendment 2026-12-10 — heal-sweep discovery extension: review-request detection + auto-registration, both repos (THI-3548)

**Context.** Since the 30-minute review-queue driver was paused (2026-12-07 cost stand-down,
THI-3329/THI-3323), no active routine detects unregistered review requests or covers platform
discovery: the 4-hour queue sweep sees only API-registered requests, and the THI-836 heal sweep
sees only dismissed-approval strandings on this repo. Live evidence (2026-12-10): #605 (~15 h)
and #590 (~24 h) sat at `REVIEW_REQUIRED` with no registered request — invisible to every sweep —
while #607, registered, was picked and approved within minutes of a sweep tick; platform #517 had
a registered request and no routine covering it. The only variable between picked-in-minutes and
stalled-for-a-day was registration, and nothing repaired registration anymore.

**Decision.** The Security-owned hourly heal sweep (routine `dfd1fe78`, runbook rev 9) gains three
additive detection clauses below the unchanged dismissed-approval tree (which keeps precedence):

- **D1 — unregistered-request detection (THI-2875):** per-repo searches — never one multi-repo
  call: the multi-repo form silently returned zero results on 2026-12-10 while platform #517 had a
  live request (Security finding F1) — for PRs with a pending review request for either machine
  identity; found-but-unregistered PRs are registered for `thingery-review-machine`.
- **D2 — `REVIEW_REQUIRED` with no pending request:** registered for `thingery-review-machine` via
  `POST /requested_reviewers` — this amendment's sole new GitHub write (verified collaborator
  right; 403 fail-closed). Drafts are excluded (F2). Before any registration the sweep re-fetches
  head + registry inside the same per-PR step and aborts on mismatch (pre-write guard, F4 — added
  after the supervised tick's one false-positive registration, platform#383, a cross-PR
  attribution slip; benign, left in place, class fixed fail-closed). Every registration logs repo,
  PR, head SHA, and clause on the sweep's run issue.
- **D3 — stale body-pin repaint (THI-2482 S2):** a machine review whose body-pinned head ≠ the
  PR's live head is re-registered; pin extraction reads only machine-identity review bodies (F3).
  Re-queuing stays with the 4-hour queue sweep — ≤4 h repaint latency accepted (Security ruling
  §9.4: direct task creation would widen the write surface and duplicate the queue sweep's
  classification).

Scope: D1–D3 cover **both repos**; the dismissed-approval tree stays this-repo-only (the gate
lives here; platform `main` has no branch protection until THI-2318 alignment, so D2 is inert on
platform today — recorded for honesty). Registration is the least-privilege repair: it cannot
approve, merge, or dismiss. Registration errors (401/403/404/422/5xx) join the auth-outage STOP
protocol; #502's standing skip and the THI-2487 block rule carry over verbatim. Security ruling:
THI-3553 APPROVED; supervised first tick THI-3554.

**Consumption gap (open).** Registrations can now accumulate faster than the 4-hour queue sweep
consumes them, and the queue sweep does not cover platform pickups — escalated to the CEO as
THI-3555 (activate driver / interim path / accept). Until it lands, registration fixes visibility,
not pickup latency.

**Rejected alternatives.**

- **(i) Re-arm the 30-minute review-queue driver.** A board cost decision (THI-3329/THI-3323
  stand-down); this amendment takes discovery at ~zero marginal cost without reversing it.
  Revisit on board signal before the 2027-01-14 ramp.
- **(ii) A new hourly queue-sweep routine.** 6× wake cost and still blind to unregistered
  requests — the gap is registration, not cadence.
- **(iii) Direct task creation from the hourly sweep.** Widens its write surface from registry
  visibility to task creation and duplicates the queue sweep's a–d classification (Economy of
  Mechanism; single-flight ADR 0009 untouched).
- **(iv) Any approval/merge/dismiss capability in the sweep.** Never; unchanged red line.

**Observation.** A 48-hour discovery-latency observation (open → registered → task → approved)
runs from 2026-12-10 on THI-3548; its report closes the follow-up.
