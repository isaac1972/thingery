// Tier dispatch (spec THI-3122 §3.2). Adapters are pure consumers of the
// injected SyncDeps — unit tests run with fake fetch/lookup, the engine (PR
// 3) wires the real safeFetch + dns pair. Tier-1 sub-adapter is chosen by the
// ops-configured endpoint shape: a Woo REST base contains /wc/v3; anything
// else is the generic JSON stock endpoint.

import type { CheckResult, ShopSyncConfig, SyncDeps, SyncItemRef } from "./types.js";
import { checkItem as wooCheck } from "./connectors/woo.js";
import { checkItem as genericJsonCheck } from "./connectors/generic-json.js";
import { checkItem as feedCheck } from "./connectors/feed.js";
import { checkItem as pageCheck } from "./connectors/page.js";

export type SyncAdapter = (
  item: SyncItemRef,
  cfg: ShopSyncConfig,
  deps: SyncDeps,
  /** Tier 2 only: run-scoped snapshot cache so the feed/sitemap is fetched
   *  once per run, not once per item. The engine (PR 3) fills it. */
  snapshot?: Set<string>,
) => Promise<CheckResult>;

export function adapterFor(cfg: ShopSyncConfig): SyncAdapter {
  switch (cfg.tier) {
    case 1:
      return (cfg.stockApiUrl ?? "").includes("/wc/v3") ? wooCheck : genericJsonCheck;
    case 2:
      return feedCheck;
    default:
      return pageCheck;
  }
}
