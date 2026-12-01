# SNAD return step — seller may require the item back before the refund

**Status:** SPEC, awaiting Security review + product sign-off (protected paths: `src/orders.ts`, `src/routes.ts`, `src/tools.ts`, `db/schema.sql`). Written against `origin/main` and the publication-pending revision of the Terms of Service (section "Returning the item."). This spec is a named precondition of the **built-state publication gate**: the revised terms cannot publish until this ships.

---

## 1. Problem

For a significantly-not-as-described (SNAD) or damaged-in-transit claim, the operator's only refund decision today is `admin_refund` #18: the Stripe refund fires immediately and the buyer keeps the item. The revised terms promise a Vinted-like alternative: the seller may require the item to be sent back before the refund is paid; the buyer pays return shipping (never refunded); the return must be shipped within 14 days of the decision; the refund is paid once the return shows tracking as handed to the carrier; if the window lapses, the claim closes and the payment is released to the seller. None of this exists in the order flow.

## 2. Context

- **Terms (binding text, publication-pending revision, "Returning the item."):** "For a claim about an item significantly not as described or damaged, the seller may require the item to be sent back before the refund is paid. If a return is required, the buyer must ship the item back — the buyer pays the return shipping unless the seller agrees otherwise, and the buyer's return-shipping cost is not refunded — and the refund is paid once the return shipment shows tracking as handed to the carrier. The return must be sent within **14 days** of the decision; if it is not, the claim is closed and the payment is released to the seller."
- **Current machine** (`src/orders.ts` TRANSITIONS, normative conditional-UPDATE protocol): `disputed` is terminal-facing with exactly three exits — `admin_refund` #18 (stripe: → `refunding` → #21 `refunded`; off_platform: #18b → `cancelled`), `dispute_autoresolve` #18a/#18c (never-shipped, 72h), `admin_release` #19/#19b (→ `payout_pending`/`completed`), plus chargeback #22/#22r/#22l.
- **Current admin surface** (`src/routes.ts`): `resolveDisputeCore(orderId, outcome: "refund"|"release", note)` — shared by the Bearer-key JSON endpoint `POST /admin/orders/:id/resolve-dispute` and the session+CSRF admin form. `refundAfterTransfer()` (routes.ts) creates the Stripe refund with `refund:{order_id}` idempotency, `exclude_label` policy, and persists `refund_id` **before** the transition (the refund is persisted before the transition — the refund-ordering guard); the cross-outcome guard fails `admin_release` closed once a `refund_id` exists.
- **Refund math** (`src/stripe.ts`): `refundCents(order, policy)` = charge total − retained label line (exclude_label) − already line-refunded label. The admin default is `exclude_label`. No `createRefundForOrder` change is needed for this feature.
- **Carrier webhooks** (`src/webhooks-carrier.ts`): events resolve to orders **tracker_id-first** (`orders.tracker_id`, UNIQUE), then `(carrier, tracking_code)` over live statuses; EasyPost statuses normalized to `pre_transit | in_transit | out_for_delivery | delivered | failure/lost | return_to_sender | unknown`.
- **Sweeps** (`src/orders-sweep.ts`): deadline rules act via `applyTransition` with `dedupeKey: sweep:{rule}:{order_id}`; rule 7 alerts stuck money; rule 9 alerts stale disputes at `DISPUTE_STALE_DAYS` (7d).
- **Live-order invariants:** `one_live_order_per_item` partial unique index and `LIVE_ORDER_ITEM_STATUSES` (items.ts ADR 0010 guard) define which statuses keep the item locked; `SOLD_COUNT_STATUSES` feeds the public seller summary.

**In scope:** the operator decision option, the buyer ship-back with tracking, the 14-day window (`RETURN_SHIP_DAYS`, default 14), refund-on-handover trigger, window-lapse release, explicit state machine, admin UI + MCP tool descriptions, label-policy interaction. **Out of scope:** platform-procured return labels (the buyer buys their own return shipping — YAGNI), post-payout claw-back (the specified repay/set-off design, untouched), the seller-netting change (pending, untouched), consumer website/UI work (separate website workstream).

## 3. Proposed design

### 3.1 Core decisions

| # | Decision | Rationale |
|---|----------|-----------|
| D1 | **New stripe-mode order status `return_pending`.** The refund decision with a required return moves `disputed → return_pending`; the money keeps being held; no Stripe call fires at decision time. | The explicit state machine lens: a pending money-holding state must be a named state, not a flag on `disputed`. Illegal transitions are then rejected structurally by `findTransition`. |
| D2 | **Refund trigger = carrier confirms handover of the return parcel** (normalized status ≥ `in_transit`: `in_transit`, `out_for_delivery`, `delivered`). Trigger is **sent, not delivered** — matches the terms sentence verbatim. Buyer-supplied tracking alone **never** fires money. | Fraud safety: a self-reported tracking code must not be able to trigger an automated refund. The degraded/no-webhook fallback is the operator explicitly confirming handover (admin action), never the raw buyer input. |
| D3 | **Ship-back deadline = `return_deadline` = decision instant + `RETURN_SHIP_DAYS`** (new config, default 14). The deadline is met by the return tracking being **recorded** (or admin-recorded/confirmed) before it lapses; carrier-scan lag after a genuine handover therefore never lapses a claim. Past the deadline with no return tracking recorded: sweep closes the claim and releases the payment to the seller. | Terms: "sent within 14 days". Evidence of sending = recorded tracking; waiting for the carrier scan would unfairly lapse late-scanned drops. The never-scanned case is covered by the operator alert (§3.6), which ends in an explicit admin `admin_refund` (refund now) or `admin_release` (release) — no wedged states. |
| D4 | **Return step is stripe-mode only.** `off_platform` orders reject the new outcome (`conflict` — no platform money is held; the terms' buyer-protection section covers card orders only). | Blast radius: off_platform machine unchanged. |
| D5 | **Return tracking is buyer-recorded once, admin-correctable.** The buyer records carrier + tracking code via a new MCP tool; the server registers a carrier tracker (same degraded path as outbound `record_tracking`: registration failure is a recorded event + `note`, not fatal). First recording wins; buyer corrections are **not** allowed after recording (operator corrects instead) — each correction writes an `order_events` row (`return_tracking_corrected`) and never moves `return_deadline`. | Prevents deadline-reset gaming; keeps an audit trail. Admin correction covers the typo case. |
| D6 | **Return shipment is a second parcel on the same order**, stored in dedicated nullable columns (`return_carrier`, `return_tracking_code`, `return_tracker_id` UNIQUE) — real columns, not JSONB, because webhook resolution and the F4-analog uniqueness guarantee need indexed lookups. Return events resolve by `return_tracker_id` only (no `(carrier, code)` fallback for returns — EasyPost tracker events always carry `tracker_id`; anything else is stored+acked with a "no live order matches" note). | `label_purchase`/`label_quote` precedent is JSONB, but those are never webhook-resolution keys. Resolution keys must be indexed and unique. |
| D7 | **Platform never procures the return label.** Buyer arranges and pays return shipping directly with the carrier; that cost is buyer-carrier money, never platform money, never refunded (nothing in the code touches it). "Unless the seller agrees otherwise" is adjudicated by the operator: the admin can force-refund immediately (seller waived the return) or release — both explicit transitions from `return_pending`. No dedicated data model for private agreements. | Terms wording; simplicity lens. |
| D8 | **Chargeback stays possible from `return_pending`** (#22 — add to `NON_TERMINAL_EXCEPT_REFUNDING`): the Stripe refund has not fired yet, so a chargeback remains the buyer's live remedy; won → restore to `return_pending` (add to `RESTORE_TARGETS`); lost → #22l `refunded` (existing). | F3 rationale (refund-in-flight is the remedy) does not apply — no refund is in flight in `return_pending`. |

### 3.2 State machine — every new/changed transition named

New status: `return_pending` (non-terminal, stripe only, unreached by sweeps other than rule 11, unreached by carrier failure rules).

| id | from → to | trigger | actors | mode | item effect |
|----|-----------|---------|--------|------|-------------|
| **#18r** | `disputed → return_pending` | `admin_refund` with outcome `refund_with_return` (admin decision option) | `admin` | `stripe` | none (item stays `sold`) |
| **#18s** | `return_pending → refunding` | `return_sent` — carrier webhook confirms handover of the **return** tracker, or admin confirms handover | `carrier`, `admin` | `stripe` | `active` (relist — same as #18) |
| **#18t** | `return_pending → payout_pending` | `return_window_lapsed` (sweep rule 11: `return_deadline < now` **and no return tracking recorded**) | `system` | `stripe` | none (item stays `sold`) |
| #18 (extended) | `disputed`, `return_pending → refunding` | `admin_refund` — immediate refund without waiting for the return (force: seller waived, carrier scan lost, degraded mode) | `admin` | `stripe` | `active` |
| #19 (extended) | `disputed`, `return_pending → payout_pending` | `admin_release` — close the claim in the seller's favor during the return window | `admin` | `stripe` | none |

Changed sets: `NON_TERMINAL_EXCEPT_REFUNDING += return_pending` (chargeback #22); `RESTORE_TARGETS += return_pending` (#22r); `LIVE_ORDER_ITEM_STATUSES += return_pending` (`one_live_order_per_item` predicate + items.ts guard); `SOLD_COUNT_STATUSES += return_pending` (named-exclusion comment updated: post-payment dispute outcome, same approximation as `disputed`). `TERMINAL_STATUSES` unchanged. Off-platform twins unchanged (#18b/#19b reachable only from `disputed`; `return_pending` unreachable in off_platform by construction — #18r is stripe-only).

**Rejected transitions (must throw `IllegalTransitionError` / `invalid_transition`, never infer):** from `return_pending`: `open_dispute`, `confirm_receipt`, `release_funds` (buyer cannot self-release a return-pending claim), `cancel_order`, `record_tracking`, `dispute_window_elapsed`, `dispute_autoresolve`, `return_window_lapsed` by any non-system actor, a second `return_sent` (from-set is `return_pending` only — once left, carrier events for the return tracker are recorded as `order_events` and ignored), `chargeback` won-restore to anything outside `RESTORE_TARGETS`. The existing normative protocol covers races: the conditional UPDATE's rowcount check makes `return_sent` (carrier) vs forced `admin_refund` vs `return_window_lapsed` mutually exclusive — the loser is treated exactly like an illegal transition.

**Set-column allowlist** (`TransitionSet`): `return_deadline` is set by #18r; `return_carrier`, `return_tracking_code`, `return_tracker_id` are set **outside** transitions (first-write-wins UPDATE guarded on the columns being NULL, in the same transaction as the `order_events` row) because recording tracking does not change status. The `tracking_corrected`-style event rows keep the audit trail.

### 3.3 Money flows

- **#18r (decision):** no Stripe call. The captured charge stays on the platform (`payment_intent_id`); nothing new is persisted beyond `return_deadline` + the note.
- **#18s (handover → refund):** exactly one refund, created via the existing `refundAfterTransfer()` + `createRefundForOrder(order, pi, stripe, "exclude_label")` with Stripe idempotency key `refund:{order_id}`, then `settleNothingDueRefund` for the zero-remainder case, then the existing `charge.refunded` webhook lands #21 → `refunded`.
  - **Ordering guard (analog of the existing refund-ordering guard in `resolveDisputeCore`):** the *admin* paths (forced refund, admin-confirmed handover) persist `refund_id` **before** the transition. The *carrier webhook* path wins its transition first (CAS), then creates the refund and persists `refund_id`; a refund-call failure leaves the order in `refunding`, where sweep rule 7's stuck-money alert already recovers it (operator reconcile, F3). The A1(b) cross-outcome guard (`admin_release` fails closed once `refund_id` exists) is unchanged and already covers the forced-release-vs-refund race.
  - During `return_pending` a `transfer_id` cannot exist (payout requires #19/#17/#16, all incompatible with the current status), so `refundAfterTransfer`'s reversal arm never fires — it is reused unchanged for safety.
- **#18t (lapse) / #19 from `return_pending` (release):** `releaseWithReconcile()` unchanged → `createTransferForOrder` (Stripe idempotency `payout:{order_id}`, `source_transaction` bound) → #20 → `paid_out`.
- **`src/stripe.ts` needs no code change.** `refundCents`, `LabelLinePolicy`, `sellerNetTransfer*` are untouched; the interactions are:
  - **Residual risk (accepted, Security-reviewed):** a handover-triggered refund keys to *a* parcel entering the carrier network, not to item identity — a wrong-parcel tracking code recorded by the buyer is a known accepted residual, adjudicated via the stale-return alert and the chargeback path (D8).
  - **Label policy:** return-step refunds always run with `exclude_label` (the admin default): a platform-bought outbound label's line is retained against the EasyPost spend. This is exactly the revised terms' statement (buyer-protection money flows): a label bought through the platform is **not** refunded unless the carrier lost/failed the delivery — and carrier-failure refunds do not route through the return path (they stay #14 → `include_label`-with-platform-label). `include_label` gains **no** new call site.
  - **Buyer's return-shipping cost:** never platform money; not represented in any refund computation (D7).
  - **The pending seller-netting change:** orthogonal — this spec only ever *releases* the full item price via the existing transfer helper or refunds the buyer via the existing refund helper; `sellerNetTransferCents` semantics are consumed, not changed.
  - **Post-payout repayment/set-off (specified, not built):** untouched — return-step refunds are pre-payout by construction.

### 3.4 Admin surfaces (`src/routes.ts`, protected)

- `resolveDisputeSchema.outcome: z.enum(["refund", "release", "refund_with_return"])`; `refund_with_return` on an off_platform order → `conflict` (409) with a clear message. JSON response gains `return_deadline` (and echoes `status: "return_pending"`).
- New admin route `POST /admin/orders/:id/return` (Bearer key JSON **and** admin-UI form parity via a shared core, same pattern as `resolveDisputeCore`): `{ action: "record" | "correct" | "confirm", carrier?, tracking_code?, note }`.
  - `record`/`correct`: write the return-tracking columns (first-write / admin-overwrite), register the carrier tracker (degraded: columns stored unverified when shipping is disabled), write the `order_events` row. `correct` replaces the code and re-registers; the superseded tracker's future events stop resolving (new `return_tracker_id` wins) and that is recorded in the event row.
  - `confirm`: operator-verified handover → `applyTransition(#18s, actor admin)` + the §3.3 refund path. Used when webhooks are not configured, the scan is lost, or the operator accepts the buyer's evidence.
- Admin UI (session + CSRF, `adminUiEnabled` gate): the dispute detail form gains the third outcome ("Refund — require the item back") with a hint line naming the deadline and the handover trigger; `return_pending` orders get a detail view: deadline, recorded tracking, tracker state, and the actions (confirm handover / record correction / refund now / release). Rate limiting (`adminAttemptLimiter`) and the boot-time `adminRouteEnabled` gate apply to the new route exactly as to the existing one.

### 3.5 MCP tool changes (`src/tools.ts`, protected)

- **New tool `record_return_tracking`** (buyer-actor, authenticated order party): input `{ order_id, carrier, tracking_code }` with the same input bounds as `record_tracking` — `order_id` UUID, `carrier` min(1) max(40), `tracking_code` min(1) max(64); the admin route `record`/`correct` actions enforce the same bounds (review bar for the implementation PRs). Behavior: order must be `return_pending` and the caller must be its buyer (`invalid_transition` / `not_authorized` otherwise; second recording → `return_already_recorded`); registers the tracker and returns `orderToPublic` + the return block. Tracker-registration failure mirrors `record_tracking`: recorded event + `note`, non-fatal.
- **`get_order`:** additive optional `return` block on the public order payload (the `orderToPublic` allowlist is extended deliberately): `{ required: true, deadline: ISO8601 | null, carrier, tracking_code, state: "awaiting_shipment" | "awaiting_handover" | "refunded" | "lapsed" | "released" }` — derived, no new source of truth.
- **Description updates** (the terms-facing copy, so agents describe reality): `open_dispute` gains: the operator may refund immediately **or** require the item back; the buyer pays return shipping; ship within the return window (default 14 days from the decision); the refund is paid once the return shows as handed to the carrier; if not shipped in time the payment is released to the seller. Any tool doc that enumerates order statuses (`get_order` docs / llms-facing docs) gains `return_pending`. Docs-site + `llms.txt` wording is a Docs follow-up on the same content.

### 3.6 Sweeps, webhooks, notifications

- **Sweep rule 11 `return_window_lapsed`** (`orders-sweep.ts`): candidates `status='return_pending' AND return_deadline < now() AND return_tracking_code IS NULL` → #18t (`dedupeKey: sweep:return_window_lapsed:{order_id}`) + `releaseWithReconcile` + notifications. Candidates with tracking recorded are **excluded** (D3) — the deadline is met by recording.
- **Stale-return alert (alert-only arm):** `return_pending` with tracking recorded but no handover for longer than `DISPUTE_STALE_DAYS` → deduped operator alert (`return_stuck:{order_id}`, `planOperatorAlert` pattern). No automatic money action: the operator resolves by confirm/refund/release.
- **`webhooks-carrier.ts`** (unchanged HMAC-verified pipeline): return-tracker events flow through the existing verify→store→process→mark webhook pipeline, so carrier-webhook signature (HMAC) verification applies unchanged to the refund trigger. Resolution order for an incoming tracker event becomes `orders.tracker_id` → `orders.return_tracker_id` → `(carrier, tracking_code)` live fallback (unchanged for outbound). For a **return** tracker: normalized status `in_transit | out_for_delivery | delivered` → #18s + §3.3 refund (webhook ordering, dedupe `carrier:{external_id}` unchanged); `pre_transit` and terminal-later events (`delivered` after handover already fired) → recorded `order_events` only; failure/lost/RTS on a return parcel → recorded + operator alert only (deliberately **not** the outbound auto-refund: the item traveling back is operator-adjudicated territory).
- **Notifications** (`src/notify/fanout.ts`, in-app + email as configured): `order.return_required` (buyer + seller; includes the deadline and "refund is paid once the return shows handed to the carrier"), `order.return_refunded` (buyer), `order.return_lapsed` (buyer + seller), `order.return_released` (buyer + seller, admin release arm). Reuse the existing dispute-notification fanout pattern and dedupe keys.

### 3.7 Terms ↔ machine mapping (built-state gate evidence)

| Terms sentence (publication-pending revision) | Machine |
|---|---|
| "the seller may require the item to be sent back before the refund is paid" | #18r `refund_with_return` → `return_pending`, no refund fires yet |
| "the buyer pays the return shipping unless the seller agrees otherwise, and the buyer's return-shipping cost is not refunded" | D5/D7: buyer-bought label; platform never procures; "agrees otherwise" = admin force-refund / release |
| "the refund is paid once the return shipment shows tracking as handed to the carrier" | #18s on handover statuses (carrier) or admin confirm (operator-verified evidence) |
| "the return must be sent within 14 days of the decision" | `return_deadline` = #18r instant + `RETURN_SHIP_DAYS` (default 14); met by recorded tracking |
| "if it is not, the claim is closed and the payment is released to the seller" | #18t sweep rule 11 → release to seller |

## 4. Data model changes (`db/schema.sql`, protected — additive, idempotent)

```sql
ALTER TABLE orders ADD COLUMN IF NOT EXISTS return_deadline     TIMESTAMPTZ;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS return_carrier      TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS return_tracking_code TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS return_tracker_id   TEXT UNIQUE;
```

- Status CHECK widen: new `DO $$` block in the established pattern, keyed on the constraint definition **not** containing `'return_pending'` (so it runs exactly once, and replays are no-ops).
- `one_live_order_per_item` widen: new `DO $$` block — drop + recreate the unique index when its predicate does not contain `'return_pending'`.
- No backfill: every pre-deploy row has the new columns NULL; NULL columns are inert for every existing query, index, and sweep.
- `order_events` needs no schema change (existing `event_type` TEXT accepts `return_tracking_recorded`, `return_tracking_corrected`, `return_handover_confirmed`, `return_stuck_alert`).

## 5. Migration plan

Expand-contract, additive only, no destructive step:

1. Schema expand ships in the same release as the code (boot-time `scripts/migrate.ts` replay of `db/schema.sql` — idempotent by construction, verified by a replay test).
2. Deploy order inside one compose rollout: migrate → app. New status is entered only by an explicit admin choice, so pre-deploy in-flight orders are unaffected; there is no dual-write or backfill window.
3. Contract step: none (no column is ever dropped).

## 6. Test plan

- **Machine (`orders.test.ts`):** legal #18r/#18s/#18t; the §3.2 rejected list from `return_pending`; #18/#19 extensions from `return_pending`; actor checks (buyer/system cannot `admin_refund`-with-return, non-system cannot `return_window_lapsed`, buyer cannot `return_sent`); off_platform rejects #18r by mode; #22 from `return_pending`; #22r restore to `return_pending`; #22l lost → `refunded`.
- **CAS/races:** `return_sent` vs forced `admin_refund` vs `return_window_lapsed` — exactly one winner; forced-refund ordering (refund_id persisted before transition, A1(a)); late handover event after the order left `return_pending` is a no-op event row.
- **Money (stripe + routes tests):** refund created exactly once (idempotency key replay); `exclude_label` deduction on a platform-bought label; nothing-due remainder settles inline; lapse/admin-release creates the transfer and never a refund; forced release after a fired refund fails closed (A1(b)).
- **Webhooks (`webhooks-carrier.test.ts`):** return-tracker resolution (second lookup; tracker-id collision with an outbound tracker resolves outbound first); handover statuses → #18s + refund; `pre_transit`/post-handover events are event-rows only; return failure → alert only; webhook replay dedupe. **Admin-correct UNIQUE collision (fail-closed):** admin `correct` sets a `return_tracker_id` already held by another order → guarded UPDATE fails → admin-visible error, no state change.
- **Sweep:** lapse fires only with `return_tracking_code IS NULL`; tracking recorded one second before the sweep read → no lapse; stale alert fires once, deduped.
- **Surfaces:** admin JSON schema (new outcome; off_platform → conflict; disabled admin route → 404); form/JSON parity through the shared core; `record_return_tracking` happy path / wrong status / double-record / tracker-registration-failure note; `get_order` return block states; schema migration replayed twice.

## 7. Rollout + rollback

- **Rollout:** single deploy (schema+app). The feature is opt-in per claim by operator choice; `RETURN_SHIP_DAYS` defaults to 14 (the terms number). No flag needed — the admin decision **is** the gate. After deploy: verify with a staging test-mode order (dispute → refund-with-return → record tracking → confirm handover → refund) before first production use; the deploy follows the standard runbook.
- **Rollback:** redeploy the previous image. All schema changes are additive and unused by old code (old code never writes `return_pending`; the widened CHECK/index predicate is harmless in both directions). An order already in `return_pending` at rollback time keeps its held funds and is resolved manually (refund or release) by the operator via the old endpoints if needed — recorded in the rollback note.
- **Blast radius:** registry-listed MCP installs see one new tool and an additive `get_order` field (no signature mutated — API-evolution lens); npm/self-host users get an idempotent migration and a config knob documented in the README table; live sessions and existing disputed orders are untouched; the public seller summary's `SOLD_COUNT_STATUSES` gains a post-payment state (same approximation class as `disputed` — stats stay truthful).

## 8. Open questions

1. **→ Security:** D2/D5 — confirm that buyer-supplied tracking must never fire money alone (carrier-handover or admin-confirm as the only triggers) and that the admin-correction-only posture for return-tracking codes is acceptable audit-wise.
2. **→ Product sign-off point:** confirm D3's deadline interpretation — "sent within 14 days" is evidenced by **recorded tracking**, not by the carrier scan (the scan still gates the refund). The terms sentence is satisfied; this records how the machine evidences "sent".
3. **→ Product sign-off:** pickup-fulfilment SNAD claims enter the same return path (item is with the buyer, mode stripe) — no special case; confirm no objection.
4. **→ Docs:** tool-description copy + `llms.txt` + docs-site order-status list update rides with PR-5 (content supplied there).
5. **Consumer website (separate website workstream):** order-page rendering of the return block and deadline; out of scope here.

## 9. PR-sized implementation steps

Every PR: feature branch + green CI; the description states the protected paths and links this spec plus the Security review and product sign-off records. No implementation PR merges without both statements.

| PR | Content | Protected paths touched | ~size |
|----|---------|--------------------------|-------|
| **1** | `db/schema.sql` expand (columns, CHECK widen, index widen) + `src/orders.ts` types/TRANSITIONS/sets (`return_pending`, #18r/#18s/#18t, set extensions, RESTORE_TARGETS/NON_TERMINAL/LIVE/SOLD_COUNT updates) + `RETURN_SHIP_DAYS` config + machine unit tests | `db/schema.sql`, `src/orders.ts` | <300 |
| **2** | Return-tracking recording: fulfillment helper (tracker registration reuse), `record_return_tracking` MCP tool, `get_order` return block | `src/tools.ts` | <300 |
| **3** | Admin surfaces: `resolveDisputeSchema` outcome, refund_with_return arm, `POST /admin/orders/:id/return` (record/correct/confirm) + admin UI form/detail + route tests | `src/routes.ts` | <300 |
| **4** | Carrier webhook return resolution + #18s refund execution + sweep rule 11 + stale alert + notifications | none of the four | <300 |
| **5** | Tool-description copy (`open_dispute` etc.), status enumerations, docs + `llms.txt` handoff to Docs | `src/tools.ts` (descriptions only) | <200 |

Sequencing: PR-1 first; PR-2/3/4 parallel after it; PR-5 last (copy frozen once machine behavior is final).
