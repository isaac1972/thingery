// THI-3594 regression net for the bilingual engine (public/i18n.js), run
// against the real script source the way tests/gallery-lightbox.test.ts and
// tests/account-i18n.test.ts run real page scripts: a minimal DOM shim shaped
// like the pages i18n.js actually serves on (login.html, src/web-pages.ts).
//
// Acceptance (issue THI-3594):
// - selecting EN applies English across the whole UI immediately (text,
//   attributes, cond/status vocabularies) and persists to localStorage;
// - switching IT<->EN repeatedly never traps Italian text as an "English"
//   snapshot;
// - a dynamic section first rendered under Italian is healed by the
//   onchange re-render — the documented injector contract (THI-1954) — and
//   the test pins the raw-engine hazard that makes that contract load-bearing
//   (a node first seen under Italian snapshots its Italian text as the
//   "English" original; injectors MUST re-render on toggle).
// No engine change: the invariant holds in the current code; these tests
// keep it from regressing.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const i18nJs = readFileSync(
  fileURLToPath(new URL("../public/i18n.js", import.meta.url)),
  "utf8",
);

/** Minimal element shim: attribute map, listener registry, DOM-ish
 *  textContent (assignment replaces children with a text node, reads
 *  concatenate children), deep cloneNode, and attribute-presence matching
 *  for the selectors i18n.js queries. */
class El {
  tag: string;
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<() => void>> = {};
  children: El[] = [];
  private text = "";
  lang = "en";
  constructor(tag: string) {
    this.tag = tag;
  }
  get textContent(): string {
    if (this.children.length > 0) return this.children.map((c) => c.textContent).join("");
    return this.text;
  }
  set textContent(v: string) {
    this.children = [];
    this.text = v;
  }
  getAttribute(name: string): string | null {
    return name in this.attrs ? this.attrs[name] : null;
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  addEventListener(event: string, handler: () => void) {
    (this.listeners[event] ??= []).push(handler);
  }
  click() {
    for (const handler of this.listeners.click ?? []) handler();
  }
  replaceChildren(...nodes: El[]) {
    this.children = nodes;
    if (nodes.length > 0) this.text = "";
  }
  cloneNode(): El {
    const copy = new El(this.tag);
    copy.attrs = { ...this.attrs };
    copy.text = this.text;
    copy.children = this.children.map((c) => c.cloneNode());
    return copy;
  }
  matches(selector: string): boolean {
    const m = /^\[([a-zA-Z0-9-]+)\]$/.exec(selector);
    return m !== null && m[1] in this.attrs;
  }
  walk(visit: (el: El) => void) {
    visit(this);
    for (const child of this.children) child.walk(visit);
  }
  /** createContextualFragment stand-in: carries the authored HTML string and
   *  a tag-stripped text view, so tests can assert which markup landed. */
  static fragment(html: string): El {
    const frag = new El("#fragment");
    frag.attrs["data-test-html"] = html;
    frag.text = html.replace(/<[^>]*>/g, "");
    return frag;
  }
}

interface Mount {
  html: El;
  switchButtons: { en: El; it: El };
  nodes: Record<string, El>;
  storage: Map<string, string>;
  window: Record<string, unknown>;
  doc: {
    documentElement: El;
    createElement: (tag: string) => El;
    createRange: () => { createContextualFragment: (html: string) => El };
    querySelectorAll: (selector: string) => El[];
  };
}

/** Mounts a login.html-shaped page (server-rendered English + data-i18n
 *  markers + a lang switch box) and evaluates the real i18n.js against it
 *  with `stored` pre-seeded in localStorage["thingery-lang"]. */
function mount(stored: string | null): Mount {
  const storage = new Map<string, string>();
  if (stored !== null) storage.set("thingery-lang", stored);

  const html = new El("html");
  const body = new El("body");
  html.children.push(body);

  const title = new El("title");
  title.setAttribute("data-i18n", "acct.title");
  title.textContent = "Account — Thingery";
  const h1 = new El("h1");
  h1.setAttribute("data-i18n", "acct.connect.h2");
  h1.textContent = "Connect your AI assistant";
  const talk = new El("p");
  talk.setAttribute("data-i18n-html", "acct.talk.li1");
  talk.textContent = "“Sell my Diplomat fountain pen, good condition, €120”";
  const ph = new El("input");
  ph.setAttribute("data-i18n-placeholder", "acct.byo.key");
  ph.setAttribute("placeholder", "API key");
  const aria = new El("button");
  aria.setAttribute("data-i18n-aria-label", "item.lbClose");
  aria.setAttribute("aria-label", "Close");
  const cond = new El("span");
  cond.setAttribute("data-i18n-cond", "like_new");
  cond.textContent = "like new";
  const status = new El("span");
  status.setAttribute("data-i18n-status", "active");
  status.textContent = "active";
  const langbar = new El("div");
  langbar.setAttribute("data-lang-switch", "");
  body.children.push(title, h1, talk, ph, aria, cond, status, langbar);

  const nodes = { title, h1, talk, ph, aria, cond, status, langbar };
  let created: { en: El | null; it: El | null } = { en: null, it: null };
  const doc = {
    documentElement: html,
    createElement: (tag: string) => new El(tag),
    createRange: () => ({
      createContextualFragment: (fragHtml: string) => El.fragment(fragHtml),
    }),
    querySelectorAll: (selector: string) => {
      const found: El[] = [];
      html.walk((el) => {
        if (el !== html && el.matches(selector)) found.push(el);
      });
      return found;
    },
  };
  // buildSwitch() appends [enBtn, itBtn] into the lang bar; grab them after eval.
  const window: Record<string, unknown> = {};
  new Function("document", "window", "localStorage", i18nJs)(
    doc,
    window,
    {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
    },
  );
  const buttons = langbar.children.filter((c) => c.attrs["data-set-lang"]);
  created = {
    en: buttons.find((b) => b.attrs["data-set-lang"] === "en") ?? null,
    it: buttons.find((b) => b.attrs["data-set-lang"] === "it") ?? null,
  };
  return {
    html,
    switchButtons: { en: created.en as El, it: created.it as El },
    nodes,
    storage,
    window,
    doc,
  };
}

interface I18nApi {
  __thingeryT: (key: string, fallback: string, params?: Record<string, string>) => string;
  __thingeryI18N: { lang: () => string; onchange: (cb: (lang: string) => void) => void };
}
const apiOf = (m: Mount) => m.window as unknown as I18nApi;

const IT_H1 = "Collega il tuo assistente AI";
const EN_H1 = "Connect your AI assistant";

describe("i18n.js toggle invariants (THI-3594)", () => {
  it("applies Italian at load from storage and restores exact English on EN, including attributes and vocabularies", () => {
    const m = mount("it");
    // Italian applied everywhere at load:
    expect(m.nodes.h1.textContent).toBe(IT_H1);
    expect(m.nodes.title.textContent).toBe("Account — Thingery"); // acct.title IT === EN string
    expect(m.nodes.talk.textContent).toContain("Vendi la mia penna stilografica");
    expect(m.nodes.ph.getAttribute("placeholder")).toBe("Chiave API");
    expect(m.nodes.aria.getAttribute("aria-label")).toBe("Chiudi");
    expect(m.nodes.cond.textContent).toBe("come nuovo");
    expect(m.nodes.status.textContent).toBe("attivo");
    expect(m.html.lang).toBe("it");
    expect(m.html.attrs["data-lang"]).toBe("it");

    m.switchButtons.en.click();

    // English restored across the whole UI, immediately:
    expect(m.nodes.h1.textContent).toBe(EN_H1);
    expect(m.nodes.talk.textContent).toContain("Sell my Diplomat fountain pen");
    expect(m.nodes.ph.getAttribute("placeholder")).toBe("API key");
    expect(m.nodes.aria.getAttribute("aria-label")).toBe("Close");
    expect(m.nodes.cond.textContent).toBe("like new");
    expect(m.nodes.status.textContent).toBe("active");
    expect(m.html.lang).toBe("en");
    expect(m.html.attrs["data-lang"]).toBe("en");
    expect(m.storage.get("thingery-lang")).toBe("en");
    expect(m.switchButtons.en.attrs["aria-pressed"]).toBe("true");
    expect(m.switchButtons.it.attrs["aria-pressed"]).toBe("false");
  });

  it("survives repeated IT<->EN round-trips without drift or consumed snapshots", () => {
    const m = mount("it");
    for (let i = 0; i < 3; i++) {
      m.switchButtons.en.click();
      expect(m.nodes.h1.textContent).toBe(EN_H1);
      expect(m.nodes.cond.textContent).toBe("like new");
      m.switchButtons.it.click();
      expect(m.nodes.h1.textContent).toBe(IT_H1);
      expect(m.nodes.cond.textContent).toBe("come nuovo");
    }
    m.switchButtons.en.click();
    expect(m.nodes.h1.textContent).toBe(EN_H1);
    expect(m.storage.get("thingery-lang")).toBe("en");
  });

  it("heals a dynamic section first rendered under Italian via the onchange re-render (THI-1954 injector contract)", () => {
    const m = mount("it");
    const api = apiOf(m);
    const section = new El("section");
    m.nodes.langbar.children.push(section); // attached, like a live section
    // Dynamic render under Italian, exactly how account.js renders sections:
    section.setAttribute("data-i18n", "acct.connect.h2");
    section.textContent = api.__thingeryT("acct.connect.h2", EN_H1);
    expect(section.textContent).toBe(IT_H1); // Italian, no EN snapshot yet
    // The injector contract: re-render on toggle (what account.js registers).
    api.__thingeryI18N.onchange(() => {
      section.textContent = api.__thingeryT("acct.connect.h2", EN_H1);
    });
    m.switchButtons.en.click();
    expect(section.textContent).toBe(EN_H1); // healed — never trapped Italian
    expect(m.storage.get("thingery-lang")).toBe("en");
  });

  it("documents the raw-engine hazard: a node first seen under Italian snapshots Italian as its EN original — injectors must re-render", () => {
    const m = mount("it");
    const api = apiOf(m);
    const section = new El("section");
    m.nodes.langbar.children.push(section); // attached, so the engine sees it
    section.setAttribute("data-i18n", "acct.connect.h2");
    section.textContent = api.__thingeryT("acct.connect.h2", EN_H1); // Italian now
    // No onchange listener: on EN the engine first-sees this node and takes
    // its Italian text as the "English" snapshot — it cannot recover the
    // server string it never saw. This is WHY the re-render contract exists.
    m.switchButtons.en.click();
    expect(section.textContent).toBe(IT_H1);
  });

  it("falls back to English for invalid or missing stored values", () => {
    for (const stored of [null, "fr", "", "EN"]) {
      const m = mount(stored);
      expect(m.html.lang).toBe("en");
      expect(m.nodes.h1.textContent).toBe(EN_H1);
    }
  });
});
