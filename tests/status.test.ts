// Public status page (monitor#133). The tests that matter most are the negative ones:
// a posture check must never reach the public record or the page, and a bad allowlist must
// show no page rather than every check.
import { describe, expect, it } from "vitest";
import { loadChecks, loadStatusPage } from "../src/config";
import type { CheckConfig } from "../src/validate";
import {
  dayKey, emptyHistory, escapeHtml, foldRun, HISTORY_DAYS, MAX_HISTORY_CHARS, parseHistory, publicCheckNames,
  RECENT_SAMPLES, renderStatusPage, summarize, validateStatusPage, type StatusPageConfig,
} from "../src/status";

const checks: CheckConfig[] = [
  { name: "site", url: "https://a.example/", ok: [200], kind: "uptime" },
  { name: "site2", url: "https://b.example/", ok: [200], kind: "uptime" },
  { name: "AUTH.gate", url: "https://c.example/api", ok: [401], kind: "posture" },
];
const page: StatusPageConfig = {
  title: "Test status",
  groups: [{ name: "G", components: [{ check: "site", label: "a.example" }, { check: "site2", label: "b.example" }] }],
};
const T0 = Date.UTC(2026, 11, 4, 12, 0, 0);
const STALE = 12 * 60_000;

describe("validateStatusPage", () => {
  it("accepts a valid allowlist and an absent block", () => {
    expect(validateStatusPage(page, checks)).toEqual([]);
    expect(validateStatusPage(undefined, checks)).toEqual([]);
  });

  it("refuses a posture check: posture is never public", () => {
    const bad = { ...page, groups: [{ name: "G", components: [{ check: "AUTH.gate", label: "x" }] }] };
    expect(validateStatusPage(bad, checks).join()).toMatch(/posture/);
  });

  it("refuses an unknown check, a repeat, a missing label and an empty group list", () => {
    expect(validateStatusPage({ ...page, groups: [{ name: "G", components: [{ check: "nope", label: "x" }] }] }, checks)).not.toEqual([]);
    expect(validateStatusPage({ ...page, groups: [{ name: "G", components: [{ check: "site", label: "x" }, { check: "site", label: "y" }] }] }, checks)).not.toEqual([]);
    expect(validateStatusPage({ ...page, groups: [{ name: "G", components: [{ check: "site", label: "" }] }] }, checks)).not.toEqual([]);
    expect(validateStatusPage({ ...page, groups: [] }, checks)).not.toEqual([]);
  });
});

describe("the shipped statusPage block", () => {
  it("is valid against the shipped inventory and names only uptime checks", () => {
    const { page: p, errors } = loadStatusPage();
    expect(errors).toEqual([]);
    expect(p).not.toBeNull();
    const byName = new Map(loadChecks().checks.map((c) => [c.name, c]));
    for (const n of publicCheckNames(p!)) expect(byName.get(n)?.kind).toBe("uptime");
  });
});

describe("foldRun", () => {
  const allow = publicCheckNames(page);

  it("drops a posture result even when the caller passes it in", () => {
    const h = foldRun(emptyHistory(), [
      { name: "site", ok: true, status: 200, ms: 40 },
      { name: "AUTH.gate", ok: false, status: 200, ms: 10 },
    ], allow, T0);
    expect(Object.keys(h.recent)).toEqual(["site"]);
    expect(Object.keys(h.days[dayKey(T0)])).toEqual(["site"]);
    expect(JSON.stringify(h)).not.toContain("AUTH.gate");
  });

  it("counts up and total per day and sums duration", () => {
    let h = emptyHistory();
    h = foldRun(h, [{ name: "site", ok: true, status: 200, ms: 40 }], allow, T0);
    h = foldRun(h, [{ name: "site", ok: false, status: 503, ms: 60 }], allow, T0 + 300_000);
    expect(h.days[dayKey(T0)].site).toEqual([1, 2, 100]);
    expect(h.recent.site.map((s) => s[1])).toEqual([1, 0]);
    expect(h.updated).toBe(T0 + 300_000);
  });

  it("caps recent samples and prunes days outside the window", () => {
    let h = emptyHistory();
    for (let i = 0; i < RECENT_SAMPLES + 10; i++) h = foldRun(h, [{ name: "site", ok: true, status: 200 }], allow, T0 + i * 300_000);
    expect(h.recent.site.length).toBe(RECENT_SAMPLES);
    const later = T0 + HISTORY_DAYS * 86_400_000;
    h = foldRun(h, [{ name: "site", ok: true, status: 200 }], allow, later);
    expect(h.days[dayKey(T0)]).toBeUndefined();
    expect(Object.keys(h.days).length).toBe(1);
  });

  // ERNST-MON165 finding 3: a day key dated after today must not stay in the record for good.
  it("drops day keys dated after today", () => {
    const h = emptyHistory();
    h.days[dayKey(T0 + 86_400_000)] = { site: [1, 1, 10] };
    h.days["9999-12-31"] = { site: [1, 1, 10] };
    const out = foldRun(h, [{ name: "site", ok: true, status: 200 }], allow, T0);
    expect(Object.keys(out.days)).toEqual([dayKey(T0)]);
  });

  it("forgets a check that left the allowlist", () => {
    let h = foldRun(emptyHistory(), [{ name: "site2", ok: true, status: 200 }], allow, T0);
    h = foldRun(h, [{ name: "site", ok: true, status: 200 }], new Set(["site"]), T0 + 300_000);
    expect(h.recent.site2).toBeUndefined();
    expect(h.days[dayKey(T0)].site2).toBeUndefined();
  });
});

describe("parseHistory", () => {
  it("falls back to empty on garbage, a wrong version, and null", () => {
    expect(parseHistory(null)).toEqual(emptyHistory());
    expect(parseHistory("{not json")).toEqual(emptyHistory());
    expect(parseHistory(JSON.stringify({ v: 2, days: {}, recent: {} }))).toEqual(emptyHistory());
    expect(parseHistory(JSON.stringify({ v: 1, days: null, recent: {} }))).toEqual(emptyHistory());
  });

  it("round-trips a clean record unchanged", () => {
    const h = foldRun(emptyHistory(), [{ name: "site", ok: true, status: 200, ms: 40 }], publicCheckNames(page), T0);
    expect(parseHistory(JSON.stringify(h))).toEqual(h);
  });

  // ERNST-MON160 finding 3: a poisoned KV value must not reach the page as markup or crash it.
  it("drops samples and buckets that are not finite numbers", () => {
    const poisoned = {
      v: 1, updated: T0,
      days: { [dayKey(T0)]: { site: [1, 1, "<b>x</b>"], site2: [1, 2, 30] }, "<i>": { site: [1, 1, 1] } },
      recent: { site: [[T0, 1, "<b>x</b>", 200], [T0, 1, 40, 200], [T0, 2, 40, 200], "junk", [1e20, 1, 40, 200]] },
    };
    const h = parseHistory(JSON.stringify(poisoned));
    expect(h.recent.site).toEqual([[T0, 1, 40, 200]]);
    expect(h.days[dayKey(T0)]).toEqual({ site2: [1, 2, 30] });
    expect(h.days["<i>"]).toBeUndefined();
    const html = renderStatusPage(summarize(page, h, T0, STALE), "https://example.invalid/repo");
    expect(html).not.toContain("<b>x</b>");
  });

  // ERNST-MON165 finding 5: up runs over total runs is not a real bucket (a ratio over 100%).
  it("drops a bucket with total below up", () => {
    const h = parseHistory(JSON.stringify({ v: 1, updated: T0, days: { [dayKey(T0)]: { site: [3, 2, 30], site2: [2, 2, 30] } }, recent: {} }));
    expect(h.days[dayKey(T0)]).toEqual({ site2: [2, 2, 30] });
  });

  // ERNST-MON165 finding 3: real history is tens of kB. A huge value costs heap to parse.
  it("refuses a raw value over the size bound", () => {
    const h = foldRun(emptyHistory(), [{ name: "site", ok: true, status: 200, ms: 40 }], publicCheckNames(page), T0);
    const json = JSON.stringify(h);
    expect(parseHistory(json + " ".repeat(MAX_HISTORY_CHARS - json.length))).toEqual(h);
    expect(parseHistory(json + " ".repeat(MAX_HISTORY_CHARS - json.length + 1))).toEqual(emptyHistory());
  });

  // ERNST-MON165 finding 4: a "__proto__" key from KV must not set the prototype of a map.
  it("does not let a __proto__ key set a prototype", () => {
    const raw = `{"v":1,"updated":${T0},"days":{"${dayKey(T0)}":{"__proto__":[1,1,1],"site":[1,1,1]}},` +
      `"recent":{"__proto__":[[${T0},1,40,200]],"site":[[${T0},1,40,200]]}}`;
    const h = parseHistory(raw);
    expect(Object.getPrototypeOf(h.days[dayKey(T0)])).toBe(Object.prototype);
    expect(Object.getPrototypeOf(h.recent)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(h.days)).toBe(Object.prototype);
    expect(JSON.stringify(h)).toBe(JSON.stringify({
      v: 1, updated: T0, days: { [dayKey(T0)]: { site: [1, 1, 1] } }, recent: { site: [[T0, 1, 40, 200]] },
    }));
  });

  it("does not crash the page on an out-of-range timestamp", () => {
    const h = parseHistory(JSON.stringify({ v: 1, updated: 1e20, days: {}, recent: { site: [[1e20, 1, 40, 200]] } }));
    expect(h.updated).toBe(0);
    expect(() => renderStatusPage(summarize(page, h, T0, STALE), "https://example.invalid/repo")).not.toThrow();
  });
});

describe("summarize", () => {
  const allow = publicCheckNames(page);

  it("is operational when every component is up and the data is fresh", () => {
    const h = foldRun(emptyHistory(), [{ name: "site", ok: true, status: 200, ms: 30 }, { name: "site2", ok: true, status: 200, ms: 50 }], allow, T0);
    const s = summarize(page, h, T0 + 60_000, STALE);
    expect(s.overall).toBe("operational");
    expect(s.groups[0].components[0]).toMatchObject({ state: "up", lastMs: 30, avgMs: 30 });
    expect(s.groups[0].components[0].uptime.d1).toBe(1);
    expect(s.groups[0].components[0].daily.length).toBe(HISTORY_DAYS);
  });

  it("is degraded when one component is down", () => {
    const h = foldRun(emptyHistory(), [{ name: "site", ok: false, status: 503 }, { name: "site2", ok: true, status: 200 }], allow, T0);
    expect(summarize(page, h, T0, STALE).overall).toBe("degraded");
  });

  // A stale board that still says "operational" is the board-lie this repo exists to prevent.
  it("is unknown, not operational, when the data is stale", () => {
    const h = foldRun(emptyHistory(), [{ name: "site", ok: true, status: 200 }, { name: "site2", ok: true, status: 200 }], allow, T0);
    const s = summarize(page, h, T0 + STALE + 1, STALE);
    expect(s.stale).toBe(true);
    expect(s.overall).toBe("unknown");
    expect(s.groups[0].components.every((c) => c.state === "unknown")).toBe(true);
  });

  it("is unknown with no history at all", () => {
    expect(summarize(page, emptyHistory(), T0, STALE).overall).toBe("unknown");
  });

  it("computes multi-day uptime from the daily buckets", () => {
    let h = emptyHistory();
    h = foldRun(h, [{ name: "site", ok: false, status: 503 }], allow, T0 - 2 * 86_400_000);
    h = foldRun(h, [{ name: "site", ok: true, status: 200 }], allow, T0);
    const c = summarize(page, h, T0, STALE).groups[0].components[0];
    expect(c.uptime.d7).toBe(0.5);
  });
});

describe("renderStatusPage", () => {
  it("escapes labels and titles", () => {
    const evil: StatusPageConfig = { title: "<script>x</script>", groups: [{ name: "G&", components: [{ check: "site", label: "<img src=x>" }] }] };
    const html = renderStatusPage(summarize(evil, emptyHistory(), T0, STALE), "https://example.invalid/repo");
    expect(html).not.toContain("<script>x</script>");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).toContain("G&amp;");
  });

  it("never prints a probe URL", () => {
    const h = foldRun(emptyHistory(), [{ name: "site", ok: true, status: 200 }], publicCheckNames(page), T0);
    const html = renderStatusPage(summarize(page, h, T0, STALE), "https://example.invalid/repo");
    expect(html).not.toContain("https://a.example/");
    expect(html).toContain("a.example");
  });

  it("names the down components in the banner", () => {
    const h = foldRun(emptyHistory(), [{ name: "site", ok: true, status: 200 }, { name: "site2", ok: false, status: 503 }], publicCheckNames(page), T0);
    const html = renderStatusPage(summarize(page, h, T0, STALE), "https://example.invalid/repo");
    expect(html).toContain("Some systems are down: b.example");
  });

  it("escapeHtml covers the five characters", () => {
    expect(escapeHtml(`&<>"'`)).toBe("&amp;&lt;&gt;&quot;&#39;");
  });
});
