// Public status page (monitor#133). A Gatus-style board rendered from the results this
// Worker already measures. It is NOT a second checker: the cron in src/index.ts probes,
// and this module only records and renders.
//
// Design borrowed (ideas only, no code) from UptimeFlare (Apache 2.0) and
// cf-workers-status-page (MIT): a 90-day daily bar per surface and an overall banner.
// Gatus supplies the recent-result bar and the response-time column.
//
// PUBLIC BY ALLOWLIST. Only the uptime checks named in `statusPage` in
// config/monitors.json are recorded and shown. Posture checks are refused by validation:
// a public board that says "the Access gate on X is open" is an attack signal. The page
// never shows a probe URL, a failure reason, or a check that is not on the list.
import type { CheckConfig } from "./validate";

export interface StatusComponent { check: string; label: string }
export interface StatusGroup { name: string; components: StatusComponent[] }
export interface StatusPageConfig { title: string; groups: StatusGroup[] }

/** One recorded probe outcome: [ts ms, ok 1/0, duration ms, http status or 0]. */
export type Sample = [number, 0 | 1, number, number];
/** Daily bucket per check: [up runs, total runs, summed duration ms]. */
export type DayBucket = [number, number, number];

export interface StatusHistory {
  v: 1;
  updated: number;
  /** "YYYY-MM-DD" (UTC) -> check name -> bucket. */
  days: Record<string, Record<string, DayBucket>>;
  /** check name -> newest-last recent samples. */
  recent: Record<string, Sample[]>;
}

export interface ProbeOutcome { name: string; ok: boolean; status: number | null; ms?: number }

export const HISTORY_KEY = "status-history";
export const HISTORY_DAYS = 90;
export const RECENT_SAMPLES = 50;
/**
 * Upper bound on the raw KV value, in characters (ERNST-MON165 finding 3). Real history is tens
 * of kB. A larger value is refused before JSON.parse, so a bad write cannot cost the Worker a
 * large parse on every page view. The bound counts UTF-16 code units, not bytes.
 */
export const MAX_HISTORY_CHARS = 1_000_000;

// --- config ---------------------------------------------------------------------------------

/** Validate the statusPage block against the inventory. Returns errors (empty = valid). */
export function validateStatusPage(raw: unknown, checks: CheckConfig[]): string[] {
  if (raw === undefined) return [];
  const errors: string[] = [];
  const sp = raw as StatusPageConfig;
  if (typeof sp !== "object" || sp === null) return ["statusPage is not an object"];
  if (typeof sp.title !== "string" || !sp.title.trim()) errors.push("statusPage.title missing");
  if (!Array.isArray(sp.groups) || !sp.groups.length) return [...errors, "statusPage.groups is empty"];
  const byName = new Map(checks.map((c) => [c.name, c]));
  const seen = new Set<string>();
  sp.groups.forEach((g, gi) => {
    if (typeof g?.name !== "string" || !g.name.trim()) errors.push(`statusPage.groups[${gi}] has no name`);
    if (!Array.isArray(g?.components) || !g.components.length) { errors.push(`statusPage.groups[${gi}] has no components`); return; }
    g.components.forEach((c, ci) => {
      const where = `statusPage.groups[${gi}].components[${ci}]`;
      if (typeof c?.label !== "string" || !c.label.trim()) errors.push(`${where} has no label`);
      const check = byName.get(c?.check);
      if (!check) { errors.push(`${where} names unknown check ${JSON.stringify(c?.check)}`); return; }
      if (check.kind !== "uptime") errors.push(`${where} names posture check ${c.check}; posture is never public`);
      if (seen.has(c.check)) errors.push(`${where} repeats check ${c.check}`);
      seen.add(c.check);
    });
  });
  return errors;
}

export function publicCheckNames(sp: StatusPageConfig): Set<string> {
  return new Set(sp.groups.flatMap((g) => g.components.map((c) => c.check)));
}

// --- history --------------------------------------------------------------------------------

export function emptyHistory(): StatusHistory {
  return { v: 1, updated: 0, days: {}, recent: {} };
}

function finite(x: unknown): number | null {
  const n = typeof x === "number" ? x : NaN;
  return Number.isFinite(n) ? n : null;
}

/** A timestamp Date can format; toISOString() throws outside +-8.64e15 and would 500 the page. */
function timestamp(x: unknown): number | null {
  const n = finite(x);
  return n !== null && n >= 0 && n <= 8.64e15 ? n : null;
}

/**
 * True for a key that must not be written with `obj[key] = ...`. Assigning "__proto__" sets the
 * prototype of the target instead of a property (ERNST-MON165 finding 4). No check name and no
 * day key is "__proto__", so the key is skipped.
 */
function unsafeKey(k: string): boolean {
  return k === "__proto__";
}

/**
 * Parse AND sanitize. Every number the renderer prints comes from here, so a sample or bucket
 * that is not a finite number is dropped, never passed through (ernst, ERNST-MON160 finding 3:
 * a poisoned KV value put raw markup into the page). A non-number is not coerced into one:
 * a string "40" is as foreign to this record as "<b>".
 */
export function parseHistory(raw: string | null): StatusHistory {
  if (!raw || raw.length > MAX_HISTORY_CHARS) return emptyHistory();
  let h: StatusHistory;
  try {
    h = JSON.parse(raw) as StatusHistory;
  } catch {
    return emptyHistory();
  }
  if (h?.v !== 1 || typeof h.days !== "object" || h.days === null || typeof h.recent !== "object" || h.recent === null) {
    return emptyHistory();
  }
  const out = emptyHistory();
  out.updated = timestamp(h.updated) ?? 0;
  for (const [day, checks] of Object.entries(h.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || typeof checks !== "object" || checks === null) continue;
    const clean: Record<string, DayBucket> = {};
    for (const [name, b] of Object.entries(checks)) {
      if (unsafeKey(name) || !Array.isArray(b)) continue;
      const [up, total, ms] = [finite(b[0]), finite(b[1]), finite(b[2])];
      if (up === null || total === null || ms === null || up < 0 || total < up) continue;
      clean[name] = [up, total, ms];
    }
    out.days[day] = clean;
  }
  for (const [name, samples] of Object.entries(h.recent)) {
    if (unsafeKey(name) || !Array.isArray(samples)) continue;
    const clean: Sample[] = [];
    for (const s of samples) {
      if (!Array.isArray(s)) continue;
      const [ts, ms, status] = [timestamp(s[0]), finite(s[2]), finite(s[3])];
      if (ts === null || ms === null || status === null || (s[1] !== 0 && s[1] !== 1)) continue;
      clean.push([ts, s[1], ms, status]);
    }
    out.recent[name] = clean.slice(-RECENT_SAMPLES);
  }
  return out;
}

export function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/**
 * Fold one run into the history. Pure. Only allowlisted checks are kept, so a posture
 * result can never reach the public record even if a caller passes it in.
 */
export function foldRun(h: StatusHistory, outcomes: ProbeOutcome[], allow: Set<string>, now: number): StatusHistory {
  const day = dayKey(now);
  const days = { ...h.days, [day]: { ...(h.days[day] ?? {}) } };
  const recent: Record<string, Sample[]> = {};
  for (const name of allow) if (h.recent[name]) recent[name] = h.recent[name];
  for (const o of outcomes) {
    if (!allow.has(o.name)) continue;
    const ms = Math.max(0, Math.round(o.ms ?? 0));
    const b = days[day][o.name] ?? [0, 0, 0];
    days[day][o.name] = [b[0] + (o.ok ? 1 : 0), b[1] + 1, b[2] + ms];
    const sample: Sample = [now, o.ok ? 1 : 0, ms, o.status ?? 0];
    recent[o.name] = [...(recent[o.name] ?? []), sample].slice(-RECENT_SAMPLES);
  }
  // Prune days outside the window (before it, or after today), and drop names that left the
  // allowlist. A future day key would otherwise stay for good (ERNST-MON165 finding 3).
  const cutoff = dayKey(now - (HISTORY_DAYS - 1) * 86_400_000);
  for (const k of Object.keys(days)) {
    if (k < cutoff || k > day) { delete days[k]; continue; }
    for (const n of Object.keys(days[k])) if (!allow.has(n)) delete days[k][n];
  }
  return { v: 1, updated: now, days, recent };
}

// --- summary --------------------------------------------------------------------------------

export type ComponentState = "up" | "down" | "unknown";

export interface ComponentSummary {
  label: string;
  state: ComponentState;
  lastMs: number | null;
  avgMs: number | null;
  uptime: { d1: number | null; d7: number | null; d30: number | null; d90: number | null };
  recent: Array<{ ts: number; ok: boolean; ms: number }>;
  /** Oldest first, HISTORY_DAYS entries; null ratio = no data that day. */
  daily: Array<{ day: string; ratio: number | null }>;
}

export interface StatusSummary {
  title: string;
  updated: number | null;
  stale: boolean;
  overall: "operational" | "degraded" | "unknown";
  groups: Array<{ name: string; components: ComponentSummary[] }>;
}

function ratioOver(h: StatusHistory, name: string, now: number, nDays: number): number | null {
  let up = 0, total = 0;
  for (let i = 0; i < nDays; i++) {
    const b = h.days[dayKey(now - i * 86_400_000)]?.[name];
    if (b) { up += b[0]; total += b[1]; }
  }
  return total ? up / total : null;
}

/** 24h uptime from recent samples when they span it, else today's bucket stands in. */
function ratio24h(samples: Sample[], now: number): number | null {
  const window = samples.filter((s) => now - s[0] <= 86_400_000);
  if (!window.length) return null;
  return window.filter((s) => s[1] === 1).length / window.length;
}

export function summarize(sp: StatusPageConfig, h: StatusHistory, now: number, staleMs: number): StatusSummary {
  const stale = !h.updated || now - h.updated > staleMs;
  let anyDown = false, anyUnknown = false;
  const groups = sp.groups.map((g) => ({
    name: g.name,
    components: g.components.map((c): ComponentSummary => {
      const samples = h.recent[c.check] ?? [];
      const last = samples[samples.length - 1];
      const state: ComponentState = !last || stale ? "unknown" : last[1] === 1 ? "up" : "down";
      if (state === "down") anyDown = true;
      if (state === "unknown") anyUnknown = true;
      const ok = samples.filter((s) => s[1] === 1);
      const daily = [];
      for (let i = HISTORY_DAYS - 1; i >= 0; i--) {
        const day = dayKey(now - i * 86_400_000);
        const b = h.days[day]?.[c.check];
        daily.push({ day, ratio: b && b[1] ? b[0] / b[1] : null });
      }
      return {
        label: c.label,
        state,
        lastMs: last ? last[2] : null,
        avgMs: ok.length ? Math.round(ok.reduce((a, s) => a + s[2], 0) / ok.length) : null,
        uptime: {
          d1: ratio24h(samples, now) ?? ratioOver(h, c.check, now, 1),
          d7: ratioOver(h, c.check, now, 7),
          d30: ratioOver(h, c.check, now, 30),
          d90: ratioOver(h, c.check, now, 90),
        },
        recent: samples.map((s) => ({ ts: s[0], ok: s[1] === 1, ms: s[2] })),
        daily,
      };
    }),
  }));
  const overall = stale ? "unknown" : anyDown ? "degraded" : anyUnknown ? "unknown" : "operational";
  return { title: sp.title, updated: h.updated || null, stale, overall, groups };
}

// --- render ---------------------------------------------------------------------------------

export function escapeHtml(s: string): string {
  let out = "";
  for (const ch of s) {
    switch (ch) {
      case "&": out += "&amp;"; break;
      case "<": out += "&lt;"; break;
      case ">": out += "&gt;"; break;
      case '"': out += "&quot;"; break;
      case "'": out += "&#39;"; break;
      default: out += ch;
    }
  }
  return out;
}

function pct(r: number | null): string {
  if (r === null) return "--";
  if (r === 1) return "100%";
  return `${(Math.floor(r * 10_000) / 100).toFixed(2)}%`;
}

function dayClass(r: number | null): string {
  if (r === null) return "nd";
  if (r >= 0.999) return "ok";
  if (r >= 0.95) return "warn";
  return "bad";
}

function iso(ts: number): string {
  return new Date(ts).toISOString().replace(".000Z", "Z").replace("T", " ");
}

const BANNER: Record<StatusSummary["overall"], string> = {
  operational: "All systems operational",
  degraded: "Some systems are down",
  unknown: "Status unknown",
};

export const STATUS_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function renderStatusPage(s: StatusSummary, repoUrl: string): string {
  const e = escapeHtml;
  const down = s.groups.flatMap((g) => g.components.filter((c) => c.state === "down").map((c) => c.label));
  const groups = s.groups.map((g) => {
    const rows = g.components.map((c) => {
      const pad = Array.from({ length: Math.max(0, RECENT_SAMPLES - c.recent.length) }, () => `<i class="nd"></i>`).join("");
      const bars = pad + c.recent.map((r) =>
        `<i class="${r.ok ? "ok" : "bad"}" title="${e(iso(r.ts))} ${r.ok ? "up" : "down"} ${r.ms}ms"></i>`).join("");
      const days = c.daily.map((d) =>
        `<i class="${dayClass(d.ratio)}" title="${e(d.day)} ${d.ratio === null ? "no data" : pct(d.ratio)}"></i>`).join("");
      return `<section class="comp">
  <div class="head"><span class="dot ${c.state}"></span><h3>${e(c.label)}</h3>
    <span class="meta">${c.lastMs === null ? "--" : `${c.lastMs} ms`}</span></div>
  <div class="bars recent" aria-label="last ${RECENT_SAMPLES} results">${bars}</div>
  <div class="stats"><span>24h <b>${pct(c.uptime.d1)}</b></span><span>7d <b>${pct(c.uptime.d7)}</b></span>
    <span>30d <b>${pct(c.uptime.d30)}</b></span><span>avg <b>${c.avgMs === null ? "--" : `${c.avgMs} ms`}</b></span></div>
  <div class="bars days" aria-label="${HISTORY_DAYS}-day history">${days}</div>
  <div class="axis"><span>${HISTORY_DAYS} days ago</span><span>${pct(c.uptime.d90)} over ${HISTORY_DAYS} days</span><span>today</span></div>
</section>`;
    }).join("\n");
    return `<h2>${e(g.name)}</h2>\n${rows}`;
  }).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="60">
<title>${e(s.title)}</title>
<style>
:root{--bg:#f7f7f8;--fg:#18181b;--mut:#6b7280;--card:#fff;--bd:#e4e4e7;--ok:#16a34a;--warn:#d97706;--bad:#dc2626;--nd:#d4d4d8}
@media (prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e5e7eb;--mut:#9ca3af;--card:#171a21;--bd:#262a33;--nd:#2f343e}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:860px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:22px;margin:0 0 16px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.06em;color:var(--mut);margin:28px 0 8px}
h3{font-size:15px;margin:0;flex:1;font-weight:600}
.banner{padding:14px 16px;border-radius:10px;color:#fff;font-weight:600}
.banner.operational{background:var(--ok)}.banner.degraded{background:var(--bad)}.banner.unknown{background:#52525b}
.sub{color:var(--mut);font-size:13px;margin-top:6px}
.comp{background:var(--card);border:1px solid var(--bd);border-radius:10px;padding:12px 14px;margin:8px 0}
.head{display:flex;align-items:center;gap:10px}.meta{color:var(--mut);font-size:13px;font-variant-numeric:tabular-nums}
.dot{width:10px;height:10px;border-radius:50%;background:var(--nd)}.dot.up{background:var(--ok)}.dot.down{background:var(--bad)}
.bars{display:flex;gap:2px;margin-top:10px}.bars i{flex:1;border-radius:2px;background:var(--nd)}
.bars.recent i{height:22px}.bars.days i{height:28px;gap:1px}
.bars i.ok{background:var(--ok)}.bars i.warn{background:var(--warn)}.bars i.bad{background:var(--bad)}
.stats{display:flex;gap:16px;flex-wrap:wrap;color:var(--mut);font-size:13px;margin-top:8px}.stats b{color:var(--fg);font-variant-numeric:tabular-nums}
.axis{display:flex;justify-content:space-between;color:var(--mut);font-size:12px;margin-top:4px}
footer{color:var(--mut);font-size:12px;margin-top:32px}footer a{color:inherit}
</style></head><body><main>
<h1>${e(s.title)}</h1>
<div class="banner ${s.overall}">${BANNER[s.overall]}${down.length ? `: ${down.map(e).join(", ")}` : ""}</div>
<div class="sub">${s.updated ? `Last check ${e(iso(s.updated))}` : "No check recorded yet"}${s.stale ? " (stale: the monitor has not reported recently)" : ""}. Checked every 5 minutes from the Cloudflare edge.</div>
${groups}
<footer>This page runs on Cloudflare. A Cloudflare-wide outage takes it down too.
<a href="/api/status.json">JSON</a> · <a href="${e(repoUrl)}">source (AGPL-3.0)</a></footer>
</main></body></html>`;
}
