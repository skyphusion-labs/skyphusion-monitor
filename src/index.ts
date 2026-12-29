// skyphusion-monitor: external security-posture + uptime checks from the CF edge.
// Probes the PUBLIC surfaces as an OUTSIDER and asserts both uptime AND security
// posture; alerts to Telegram ONLY on a failed assertion (quiet when healthy).
//
// monitor#42: this file is the ENGINE only. The probe inventory lives in
// config/monitors.json (CI-validated, bundled at build); every operational knob
// is a wrangler var with a safe default (src/config.ts). No estate hostname or
// magic number belongs here.
import type { Env } from "./env";
import { loadChecks, loadStatusPage, loadWorkersDevPolicy, tunables, type Tunables } from "./config";
import { foldRun, HISTORY_KEY, parseHistory, publicCheckNames, renderStatusPage, STATUS_CSP, summarize } from "./status";
import { assessResponse, type CheckConfig, type CheckKind } from "./validate";
import { assessWorkersDevCoverage, coverageSignature, prefixExposedWorkers, summarizeCoverage, type SubdomainState } from "./coverage";
import { assessSchedule, parseRepo, type ScheduleCounts } from "./schedule";
import { AGE_CHECK_NAME, AGE_STATE_KEY, runResourceAge, type AgeState } from "./azure-age";
import { ROUND_CHECK_NAME, ROUND_STATE_KEY, runRoundCheck, type RoundState } from "./conformance-round";

interface Result { name: string; kind: CheckKind; url: string; status: number | null; expected: number[]; ok: boolean; reason?: string; note?: string; ms?: number }

// --- Linear string scanners (js/polynomial-redos, CodeQL high) ----------------------------------
// FOUR quadratic regexes lived in this file and all four are replaced by the two scanners below.
// They were REAL rather than theoretical: this Worker fetches remote hosts and reads their bodies,
// and the values it strips slashes from are configuration whose SHAPE it does not control, so
// "uncontrolled data" here means "whatever a remote host, or a mistyped shell-to-file secret put,
// hands us". A quadratic match burns Worker CPU on one hostile or merely broken input, and the
// thing that would page about that outage is this Worker.
//
// MEASURED on node v26 (V8, the same backtracking engine class workerd runs), input doubling:
//   /\/+$/      on "/".repeat(n) + "x" : n=2k 1.4ms, 4k 5.1ms, 8k 22ms, 16k 85ms, 32k 329ms
//   /<([^>]+)>/ on "<".repeat(n)       : n=2k 1.6ms, 4k 7.3ms, 8k 24ms, 16k 89ms, 32k 333ms
// Time rises ~4x per 2x of input, which is what quadratic looks like. The scanners below are flat
// below 0.001ms across that entire range.
//
// WHY they were quadratic, which is the part worth keeping in your head:
//   `\/+$` is ambiguous about WHERE a run of slashes starts. On "/////x" the engine tries every
//   start position; each time it consumes the whole run, fails `$` on the trailing "x", and
//   backtracks through every shorter length of that run. O(n) doomed start positions at O(n) each.
//   `<([^>]+)>` has the same defect one level up: `[^>]` ALSO matches "<", so the opening delimiter
//   overlaps the body class and EVERY "<" is a candidate start. On "<<<<<<" each start scans the
//   rest of the string hunting a ">" that is not there.
//
// THE FIX IS AN INDEX SCAN, NOT A TIGHTER REGEX, and that is a deliberate choice. The estate's
// worked example (vivijure-control-plane src/auth.ts, looksLikeEmail/EMAIL_RE) uses the two
// standard techniques: a length cap evaluated FIRST, and character classes that EXCLUDE the
// separator so every character has exactly one role. Both apply here and either alone would close
// the DoS. A scan is used instead because it is stronger on both counts: no backtracking engine is
// left to reason about, so linearity is structural rather than argued, and no length cap is needed,
// so no input becomes newly rejected. This file already set that precedent once, in the hand-rolled
// whitespace collapse in pingDeadman that replaced a \s+ regex for this same CodeQL rule.
//
// NO BEHAVIOUR CHANGE, and that is the claim that had to be proved rather than asserted. Both
// scanners are differentially equivalent to the regexes they replace across 29,524 + 21,845
// EXHAUSTIVELY enumerated strings over the alphabets that matter, 400,000 randomised strings, and
// 19 named real-world cases: 0 mismatches. Unlike the auth.ts fix there is deliberately nothing
// stricter here; if a value was accepted before, it is accepted now, byte for byte. The non-obvious
// case the exhaustive pass pinned down is "a<>b<c>", where the regex SKIPS the empty "<>" pair and
// matches "<c>"; unwrapAngleAddr preserves that by advancing past a rejected pair rather than
// giving up at the first "<".
//
// The scan is linear on the REJECTING path too, which is the path an attacker picks. The only case
// that continues the loop is a ">" sitting immediately after the "<" (an O(1) probe), because any
// longer probe either succeeds and returns or runs to end of string and returns. No input makes it
// rescan a region it has already crossed.

/** Strip trailing "/" characters. Linear by construction; see the note above. */
export function stripTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return end === s.length ? s : s.slice(0, end);
}

/**
 * Unwrap the FIRST `<addr>` pair and return its contents trimmed; return the input unchanged when
 * there is no such pair. Exactly `/<([^>]+)>/` semantics, minus the backtracking. Linear by
 * construction; see the note above.
 */
export function unwrapAngleAddr(t: string): string {
  let from = 0;
  for (;;) {
    const lt = t.indexOf("<", from);
    if (lt === -1) return t;
    const gt = t.indexOf(">", lt + 1);
    if (gt === -1) return t;
    if (gt > lt + 1) return t.slice(lt + 1, gt).trim();
    from = gt; // empty "<>": the regex skipped it and kept looking, so do the same
  }
}

/**
 * Derive /health `sick` from the last-run record.
 *
 * `ok`/`sick` mean "the board is clean" (what Gatus polls), not "posture-only".
 * Uptime failures must flip sick. The old form `(posture ?? failures) > 0` fails
 * that when posture is 0 and failures is N: `??` does not substitute for 0.
 * Issue #58.
 */
export function isSickFromLastRun(last: {
  failures: number;
  posture?: number;
  configError?: boolean;
  alertingMute?: boolean;
}): boolean {
  // fc#2079: alertingMute flips /health RED on its own, with zero check failures.
  // "Red and silent" was the state this Worker was actually found in, and it is the
  // worst one: every other defect surfaces as an alert, and a defect in alerting
  // surfaces as nothing at all. A monitor that cannot page is not a healthy monitor,
  // so the mute itself is a failure and must be visible BEFORE an outage needs it.
  return (last.failures ?? 0) > 0 || !!last.configError || !!last.alertingMute;
}

async function attemptCheck(c: CheckConfig, t: Tunables): Promise<Result> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), c.timeoutMs ?? t.fetchTimeoutMs);
  const started = Date.now();
  try {
    const res = await fetch(c.url, { method: "GET", redirect: "manual", signal: ctrl.signal,
      headers: { "user-agent": t.userAgent } });
    // Read the body only when a marker assertion needs it.
    const body = c.bodyMustNotInclude?.length || c.bodyMustInclude?.length ? await res.text().catch(() => "") : "";
    const a = assessResponse(c, res.status, (h) => res.headers.get(h), body);
    return { name: c.name, kind: c.kind, url: c.url, status: res.status, expected: c.ok, ok: a.ok, reason: a.reason, note: c.note, ms: Date.now() - started };
  } catch (e) {
    return { name: c.name, kind: c.kind, url: c.url, status: null, expected: c.ok, ok: false, reason: String(e), note: c.note, ms: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}
async function runCheck(c: CheckConfig, t: Tunables): Promise<Result> {
  let r = await attemptCheck(c, t);
  if (!r.ok) { await new Promise(res => setTimeout(res, t.retryDelayMs)); r = await attemptCheck(c, t); } // retry once: tolerate a transient blip
  return r;
}
async function runAll(checks: CheckConfig[], t: Tunables): Promise<Result[]> {
  return Promise.all(checks.map((c) => runCheck(c, t)));
}

/**
 * Resolve the PRIMARY alert transport, or null when alerting is unconfigured.
 *
 * TELEGRAM, and specifically the bot Conrad already runs (`skyphusion-gatus`),
 * by his ruling on fc#2172: "Telegram as the primary with postern email as the
 * secondary". The previous target was public ntfy.sh, which he DECLINED as a new
 * vendor for a problem two already-trusted ones solve. The env var names are the
 * ones the existing fleet runbook already used (`GATUS_TELEGRAM_BOT_TOKEN`,
 * `GATUS_TELEGRAM_CHAT_ID`) on purpose: this is REUSE of one bot, not a second
 * bot pointed at the same human, because the second one rots silently.
 *
 * Both are SECRETS, not vars. This repo is PUBLIC: the bot token can post as the
 * bot, and the chat id identifies a private chat. `TELEGRAM_API_BASE` is a var so
 * a test can drive this function without either secret.
 *
 * Exported so tests/notify.test.ts can assert the mute path is still REACHABLE.
 * An alert channel is the one thing here that cannot be allowed to fail quietly.
 */
export function alertTransport(env: Env): { url: string; chatId: string } | null {
  const base = stripTrailingSlashes((env.TELEGRAM_API_BASE ?? "").trim()) || "https://api.telegram.org";
  const token = (env.GATUS_TELEGRAM_BOT_TOKEN ?? "").trim();
  const chatId = (env.GATUS_TELEGRAM_CHAT_ID ?? "").trim();
  if (!token || !chatId) return null;
  return { url: `${base}/bot${token}/sendMessage`, chatId };
}

const TELEGRAM_MAX_TEXT = 4096;
const TRUNCATION_MARK = "\n... (truncated)";

/**
 * Send one alert. Returns TRUE only when the transport accepted it.
 *
 * The old version returned void and ignored the response, so a 401 from a rotated
 * token, a 403 from a bot blocked by its recipient, or a network throw all looked
 * exactly like a delivered page. That is how this Worker came to be red and silent
 * for days. The boolean is load-bearing: scheduled() uses it to decide whether the
 * independent dead-man observer should be allowed to stay quiet.
 *
 * NEVER log `target.url`: the bot token is a path segment of it. Status only.
 */
export async function notify(env: Env, title: string, body: string, urgent: boolean, tags: string): Promise<boolean> {
  const target = alertTransport(env);
  if (!target) {
    console.log("alert: transport UNCONFIGURED, nothing sent");
    return false;
  }
  const frame = (b: string) => `${urgent ? "[URGENT] " : ""}${title}\n\n${b}\n\n(${tags})`;
  let text = frame(body);
  if (text.length > TELEGRAM_MAX_TEXT) {
    // Telegram rejects sendMessage text over 4096 characters, and the widest outage builds the
    // longest body: cut the BODY (title and tags stay) and say so, rather than lose the page.
    const room = Math.max(0, TELEGRAM_MAX_TEXT - (text.length - body.length) - TRUNCATION_MARK.length);
    let cut = body.slice(0, room);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1); // never split a surrogate pair
    text = frame(cut + TRUNCATION_MARK);
  }
  try {
    const res = await fetch(target.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: target.chatId, text, disable_web_page_preview: true }),
    });
    if (!res.ok) {
      // Status only. The url carries the token and the body carries the chat id.
      console.log("alert: transport REJECTED the send", { status: res.status });
      await recordDelivery(env, false, "send");
      return false;
    }
    await recordDelivery(env, true, "send");
    return true;
  } catch {
    console.log("alert: transport THREW, send not delivered");
    await recordDelivery(env, false, "send");
    return false;
  }
}

// monitor#100: the LAST delivery outcome, persisted. alertingMute used to be recomputed per run
// from "was a send attempted and did it fail", so a run with nothing alertable attempted no send
// and read NOT mute even when the last send had failed. A standing non-alertable failure (the
// workers.dev coverage verdict pages hourly, not every 5 minutes) made that 11 runs in 12, and the
// dead-man ping went out on every one of them.
//
// `source` says who wrote it. A real send is the only thing that can prove the CHAT works (getMe
// sees the token, not a blocked bot or a wrong chat id), so a passing probe clears only a failure
// the probe itself found. `fp` ties the record to the credential pair it was measured against, so
// rotating the secret (the actual fix) discards a stale failure instead of leaving a quiet estate
// mute until some unrelated alert happens to fire. fp is a truncated hash, never the token.
const DELIVERY_KEY = "alert-delivery";
const PROBE_KEY = "alert-probe";
const ALERT_PROBE_INTERVAL_MS = 20 * 3_600_000; // daily, like the cert probe

interface DeliveryState { ts: number; ok: boolean; source: "send" | "probe"; fp: string }

async function transportFingerprint(env: Env): Promise<string> {
  const data = new TextEncoder().encode(`${(env.GATUS_TELEGRAM_BOT_TOKEN ?? "").trim()}:${(env.GATUS_TELEGRAM_CHAT_ID ?? "").trim()}`);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(d.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function readDelivery(env: Env): Promise<DeliveryState | null> {
  try {
    const raw = await env.MONITOR_STATE.get(DELIVERY_KEY);
    if (!raw) return null;
    const d = JSON.parse(raw) as DeliveryState;
    return d.fp === await transportFingerprint(env) ? d : null; // a record for another credential is not evidence
  } catch {
    return null;
  }
}

async function recordDelivery(env: Env, ok: boolean, source: "send" | "probe", now = Date.now()): Promise<void> {
  try {
    const rec: DeliveryState = { ts: now, ok, source, fp: await transportFingerprint(env) };
    await env.MONITOR_STATE.put(DELIVERY_KEY, JSON.stringify(rec));
  } catch {
    console.log("alert: delivery outcome NOT recorded (KV write failed)");
  }
}

/** Daily Telegram getMe: finds a revoked token on a quiet day. 1 subrequest, no message to a human. */
async function probeAlertTransport(env: Env, now: number): Promise<void> {
  const target = alertTransport(env);
  if (!target) return; // unconfigured is already mute
  const raw = await env.MONITOR_STATE.get(PROBE_KEY);
  if (raw && now - (JSON.parse(raw) as { ts: number }).ts < ALERT_PROBE_INTERVAL_MS) return;
  let ok = false;
  try {
    const res = await fetch(target.url.replace(/\/sendMessage$/, "/getMe"), { method: "GET" });
    ok = res.ok;
    if (!ok) console.log("alert: getMe probe REJECTED", { status: res.status }); // status only: the url carries the token
  } catch {
    console.log("alert: getMe probe THREW");
  }
  await env.MONITOR_STATE.put(PROBE_KEY, JSON.stringify({ ts: now }));
  if (!ok) await recordDelivery(env, false, "probe", now);
  else {
    const prev = await readDelivery(env);
    if (prev && !prev.ok && prev.source === "probe") await recordDelivery(env, true, "probe", now);
  }
}

async function alert(env: Env, fails: Result[]): Promise<boolean> {
  const posture = fails.filter(f => f.kind === "posture");
  const title = posture.length
    ? `SECURITY: ${posture.length} posture regression(s)` + (fails.length > posture.length ? ` + ${fails.length - posture.length} uptime` : "")
    : `skyphusion: ${fails.length} surface(s) down`;
  const lines = fails.map(f =>
    `${f.kind === "posture" ? "[SEC] " : ""}${f.name}: ${f.reason ?? `status ${f.status}`} (want ${f.expected.join("/")})` +
    (f.note ? ` -- ${f.note}` : ""));
  return await notify(env, title, lines.join("\n"), posture.length > 0, posture.length ? "rotating_light,lock" : "warning");
}

async function recordRun(env: Env, results: Result[], alertingMute: boolean): Promise<void> {
  const fails = results.filter(r => !r.ok);
  const postureFails = fails.filter(f => f.kind === "posture");
  await env.MONITOR_STATE.put("last-run",
    JSON.stringify({ ts: Date.now(), checks: results.length, failures: fails.length,
      posture: postureFails.length, alertingMute, failNames: fails.map(f => f.name),
      // Vantage surprises must self-diagnose from KV (the first #42 deploy
      // failed 2 checks with no way to see WHY without code archaeology).
      // Internal state only; /health still never exposes names or reasons.
      failReasons: fails.map(f => `${f.name}: ${f.reason ?? `status ${f.status}`}`) }),
    { expirationTtl: 86_400 });
}

// monitor#133: fold this run into the public status history. Only the allowlisted uptime
// checks are kept (foldRun enforces it). One KV put per run. A failure here never touches
// the probe verdict, alerting or the dead-man: the page is a view, not a control.
// Read-modify-write on one key from both the cron and /run: a rare overlap loses one sample.
// That is acceptable for a view.
async function recordHistory(env: Env, results: Result[], now = Date.now()): Promise<void> {
  const { page } = loadStatusPage();
  if (!page) return;
  try {
    const h = parseHistory(await env.MONITOR_STATE.get(HISTORY_KEY));
    const next = foldRun(h, results, publicCheckNames(page), now);
    await env.MONITOR_STATE.put(HISTORY_KEY, JSON.stringify(next));
  } catch (e) {
    console.log("status history: write failed", String(e));
  }
}

const REPO_URL = "https://github.com/skyphusion-labs/skyphusion-monitor";

// monitor#42 fail-closed: an invalid/missing probe inventory must never become a
// silent empty run. Record it (flips /health RED via posture=1) and page ONCE
// per window (KV-deduped) instead of every 5 minutes.
async function recordConfigFailure(env: Env, errors: string[]): Promise<void> {
  await env.MONITOR_STATE.put("last-run",
    JSON.stringify({ ts: Date.now(), checks: 0, failures: 1, posture: 1,
      failNames: ["config-invalid"], configError: true }),
    { expirationTtl: 86_400 });
  const already = await env.MONITOR_STATE.get("config-error-alerted");
  if (already) return;
  // Record the dedupe key only once the page was DELIVERED: writing it first let a Telegram
  // 5xx or a mute transport suppress the page for the whole 6h window.
  const sent = await notify(env, "skyphusion-monitor: probe config INVALID (fail-closed)",
    errors.join("\n"), true, "rotating_light,gear");
  if (sent) await env.MONITOR_STATE.put("config-error-alerted", "1", { expirationTtl: 21_600 });
}

// --- delivery dead-man (#278) --------------------------------------------------------------------
// The mail-relay dead-man address routes to this Worker. Any delivered mail proves the WHOLE
// outbound path worked (fleet mail relay -> direct-to-MX egress -> CF MX for skyphusion.org ->
// Email Routing -> here). We GET the HC.io check ping URL so HC.io does NOT page; if ANY hop
// breaks, no mail arrives, no ping, and HC.io fires after timeout(3600s)+grace(900s). Per-function
// key: this Worker holds ONLY the check's ping URL (HC_DEADMAN_PING_URL secret), NEVER the HC.io
// management key. The allowed envelope sender is the DEADMAN_FROM var (mail-relay-deadman.sh).

/** Result of a dead-man GET (no secrets). Used for KV observability. */
type DeadmanPingResult = { ok: boolean; status?: number; err?: string };

async function pingDeadman(url: string): Promise<DeadmanPingResult> {
  // Secrets and env can carry trailing newlines/spaces from shell-to-file puts;
  // startsWith can still pass while fetch fails on a URL with \n (fc#1272).
  // Trailing slash -> HC 400. stripTrailingSlashes, not a regex and not a slice loop.
  const clean = stripTrailingSlashes(url.trim());
  if (!clean.startsWith("https://hc-ping.com/")) {
    return { ok: false, err: "url-not-hc-ping" };
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 10_000);
  try {
    // Plain GET. (A custom User-Agent was removed after Worker-side 403s; bare fetch
    // is what we need to keep working for both email and cron dead-men.)
    const res = await fetch(clean, { method: "GET", signal: ctrl.signal, redirect: "manual" });
    // HC returns 200 OK on success; anything else is a failed reset.
    if (res.ok) return { ok: true, status: res.status };
    // Capture a short body snippet (no secrets expected) so 403/400 is diagnosable.
    let snippet = "";
    try {
      const raw = (await res.text()).slice(0, 80);
      // Collapse runs of ASCII whitespace without a polyredos-prone \s+ regex (CodeQL).
      let out = "";
      let space = false;
      for (let i = 0; i < raw.length; i++) {
        const c = raw.charCodeAt(i);
        const isWs = c === 9 || c === 10 || c === 13 || c === 32;
        if (isWs) {
          if (!space && out.length) { out += " "; space = true; }
        } else {
          out += raw[i];
          space = false;
        }
      }
      snippet = out.trim();
    } catch {
      /* ignore */
    }
    return { ok: false, status: res.status, err: snippet || `http-${res.status}` };
  } catch (e) {
    // swallow throw: a failed ping just means HC.io pages if it persists -- safe-fail.
    return { ok: false, err: e instanceof Error ? e.name : "fetch-failed" };
  } finally {
    clearTimeout(t);
  }
}

/** sha256 hex prefix of a string -- for secret shape compare without revealing values. */
async function sha12(s: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 12);
}

/** scheduled()-side flush of email-path dead-man (fc#1272). Safe to call from fetch too. */
async function flushDeadmanEmailPending(env: Env): Promise<void> {
  const pending = await env.MONITOR_STATE.get("deadman-email-pending");
  if (!pending) return;
  const url = stripTrailingSlashes((env.HC_DEADMAN_PING_URL ?? "").trim());
  if (!url.startsWith("https://hc-ping.com/")) return;
  const ping = await pingDeadman(url);
  if (!ping.ok) {
    console.log("deadman scheduled flush: HC ping failed", ping);
    return; // leave pending so the next cron retries
  }
  await env.MONITOR_STATE.delete("deadman-email-pending");
  const prev = await env.MONITOR_STATE.get("deadman-email-last");
  let base: Record<string, unknown> = { ts: Date.now() };
  if (prev) {
    try {
      base = { ...JSON.parse(prev), ...base };
    } catch {
      /* ignore */
    }
  }
  await env.MONITOR_STATE.put(
    "deadman-email-last",
    JSON.stringify({
      ...base,
      pending: false,
      pingOk: true,
      pingStatus: ping.status ?? 200,
      pingVia: "scheduled",
      pingTs: Date.now(),
    }),
    { expirationTtl: 86_400 * 7 },
  );
}

/** Bare addr lowercased; strips `Name <addr>` wrappers. Empty in -> empty out. */
export function normalizeEmailAddr(s: string | null | undefined): string {
  if (!s) return "";
  const t = s.trim().toLowerCase();
  return unwrapAngleAddr(t);
}

// --- Cloudflare API helper ---------------------------------------------------------------------
// Shared by the cert-expiry probe and the workers.dev coverage sweep. Each caller passes its OWN
// per-function token; there is deliberately no ambient/default credential here.

interface CfEnvelope<T> { success: boolean; result: T | null; result_info?: { total_count?: number; page?: number; total_pages?: number } }

async function cfApi<T>(token: string, path: string, ua: string): Promise<CfEnvelope<T>> {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    headers: { Authorization: `Bearer ${token}`, "user-agent": ua },
  });
  if (!res.ok) throw new Error(`CF API ${path}: HTTP ${res.status}`);
  const j = await res.json() as CfEnvelope<T>;
  if (!j.success || j.result === null || j.result === undefined) throw new Error(`CF API ${path}: success=false`);
  return j;
}

// --- TLS cert-expiry probe (monitor#3 part 2) ------------------------------------------------
// Daily (KV-gated) sweep of every active zone's ssl/certificate_packs via the CF API; ntfy-warns
// when any ACTIVE cert is within certWarnDays of expires_on. Info-only on /health (no status
// flip: CF Universal SSL auto-renews ~30d out, and a fully-expired cert already fails the uptime
// probes -- this is the early-warning lane, not a pager). Per-function key: CF_CERT_READ_TOKEN
// is read-scoped (Zone Read + SSL and Certificates Read) and never the account admin token.

interface CertState { ts: number; zones?: number; soonestDays?: number | null; warned?: number; notifyFailed?: boolean; error?: string }

const CERT_UA = "skyphusion-monitor/cert-expiry (+monitor#3)";

async function maybeCheckCerts(env: Env, t: Tunables, now: number): Promise<void> {
  const raw = await env.MONITOR_STATE.get("cert-check");
  if (raw && now - (JSON.parse(raw) as CertState).ts < t.certCheckIntervalMs) return;
  if (!env.CF_CERT_READ_TOKEN) {
    // monitor#101: an unset token was a silent no-op, so the early-warning lane could be absent
    // for good with nothing saying so. Record it (daily-gated above); /health shows probeError.
    // Still info-only: it never flips /health ok.
    await env.MONITOR_STATE.put("cert-check", JSON.stringify({ ts: now, error: "CF_CERT_READ_TOKEN unset" } satisfies CertState));
    return;
  }
  try {
    const zoneList = await cfApi<{ id: string; name: string }[]>(env.CF_CERT_READ_TOKEN, "/zones?status=active&per_page=50", CERT_UA);
    const zones = zoneList.result!;
    // per_page=50 with no total_count check is a truncated census that reads complete. Same
    // guard as the workers.dev sweep; the error lands in cert-check and shows as probeError.
    const zoneTotal = zoneList.result_info?.total_count;
    if (typeof zoneTotal === "number" && zoneTotal > zones.length) {
      throw new Error(`zone enumeration truncated: total_count ${zoneTotal} > ${zones.length} returned`);
    }
    const warnings: string[] = [];
    let soonestDays: number | null = null;
    for (const z of zones) {
      const packs = (await cfApi<{ status: string; certificates?: { expires_on?: string }[] }[]>(
        env.CF_CERT_READ_TOKEN, `/zones/${z.id}/ssl/certificate_packs`, CERT_UA)).result!;
      for (const p of packs) {
        if (p.status !== "active") continue;
        for (const c of p.certificates ?? []) {
          if (!c.expires_on) continue;
          const days = Math.floor((Date.parse(c.expires_on) - now) / 86_400_000);
          if (soonestDays === null || days < soonestDays) soonestDays = days;
          if (days <= t.certWarnDays) warnings.push(`${z.name}: TLS cert expires in ${days}d (${c.expires_on})`);
        }
      }
    }
    // monitor#101 (c): send FIRST and record the result with the state, so a failed warning shows on
    // /health as cert.notifyFailed instead of vanishing for the 20h window. The state still advances
    // either way: retrying here would repeat the 1+N zone sweep every 5 minutes while Telegram is down.
    const sent = warnings.length
      ? await notify(env, `TLS: ${warnings.length} cert(s) near expiry`, warnings.join("\n"), false, "warning,lock")
      : true;
    await env.MONITOR_STATE.put("cert-check",
      JSON.stringify({ ts: now, zones: zones.length, soonestDays, warned: warnings.length, notifyFailed: !sent } satisfies CertState));
  } catch (e) {
    // Record the failure (visible on /health) and let the next daily window retry; a broken
    // cert probe must not fail the run or page -- the surfaces themselves are still covered.
    await env.MONITOR_STATE.put("cert-check", JSON.stringify({ ts: now, error: String(e) } satisfies CertState));
  }
}

// --- workers.dev coverage sweep (fc#1194 / fc#1180 F2) -----------------------------------------
// The one check in this Worker that is NOT a probe, because it CANNOT be one: Cloudflare answers
// 404 `error code: 1042` for every sibling *.workers.dev subrequest, enabled and disabled alike
// (measured, see config/monitors.json $comment and src/coverage.ts). So the Worker LIST and the
// workers.dev state both come from the API, which makes coverage DERIVED: a Worker deployed
// tomorrow is assessed the moment it exists rather than waiting for someone to remember it.
//
// Every failure mode here is LOUD. Missing credential, HTTP error, success-with-zero-results,
// truncated enumeration, non-boolean state: all of them FAIL the posture check. There is no
// path where this degrades to a quiet skip, because a quiet skip is indistinguishable from
// "nothing is exposed", which is the exact defect this replaces.

interface CoverageState {
  ts: number;
  ok: boolean;
  scripts: number;
  allowed: number;
  enabled: number;
  sig: string;
  /** Human summary INCLUDING script names -- internal (KV, ntfy, gated /run) only, never /health. */
  summary: string;
  error?: string;
}

const COVERAGE_UA = "skyphusion-monitor/workers-dev-coverage (+fc#1194)";
const COVERAGE_KEY = "workersdev-coverage";
const COVERAGE_CHECK_NAME = "COVER.workers-dev";
// Bound concurrent subrequests; the sweep is 1 + N calls and N grows with the account.
const COVERAGE_BATCH = 8;

async function sweepWorkersDev(env: Env, now: number): Promise<CoverageState> {
  const { policy, errors } = loadWorkersDevPolicy();
  if (errors.length) throw new Error(`workersDev policy invalid: ${errors.join("; ")}`);

  const list = await cfApi<{ id?: string }[]>(env.CF_WORKERS_READ_TOKEN, `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts`, COVERAGE_UA);
  const names = (list.result ?? []).map((s) => s.id).filter((n): n is string => typeof n === "string" && n.length > 0).sort();
  // A paginated list read with no total_count check is a truncated census. This endpoint does
  // not paginate today; assert that rather than assume it forever.
  const total = list.result_info?.total_count;
  if (typeof total === "number" && total > names.length) {
    throw new Error(`worker enumeration truncated: total_count ${total} > ${names.length} returned`);
  }

  const states: SubdomainState[] = [];
  for (let i = 0; i < names.length; i += COVERAGE_BATCH) {
    const batch = names.slice(i, i + COVERAGE_BATCH);
    states.push(...await Promise.all(batch.map(async (name): Promise<SubdomainState> => {
      const r = await cfApi<{ enabled?: unknown; previews_enabled?: unknown }>(
        env.CF_WORKERS_READ_TOKEN,
        `/accounts/${env.CF_ACCOUNT_ID}/workers/scripts/${encodeURIComponent(name)}/subdomain`,
        COVERAGE_UA);
      // Coercing a missing field to false would invent the reassuring answer. Refuse instead.
      if (typeof r.result?.enabled !== "boolean") throw new Error(`${name}: subdomain.enabled is not a boolean`);
      const previews = r.result?.previews_enabled;
      return { script: name, enabled: r.result.enabled, previewsEnabled: typeof previews === "boolean" ? previews : null };
    })));
  }

  const findings = assessWorkersDevCoverage(states, policy);
  return {
    ts: now,
    ok: findings.length === 0,
    scripts: states.length,
    allowed: policy.allowed.length,
    enabled: states.filter((s) => s.enabled).length,
    sig: coverageSignature(findings),
    summary: summarizeCoverage(findings, states.length, prefixExposedWorkers(states, policy)),
  };
}

/**
 * Returns the current verdict, refreshing it at most once per sweep interval.
 * `alertable` is true only on a run that actually re-swept, so a STANDING failure pages hourly
 * instead of every 5 minutes while /health stays RED continuously.
 */
async function coverageVerdict(env: Env, t: Tunables, now: number): Promise<{ state: CoverageState; alertable: boolean }> {
  const raw = await env.MONITOR_STATE.get(COVERAGE_KEY);
  const prev = raw ? JSON.parse(raw) as CoverageState : null;
  if (prev && now - prev.ts < t.workersDevSweepIntervalMs) return { state: prev, alertable: false };

  let next: CoverageState;
  if (!env.CF_WORKERS_READ_TOKEN || !env.CF_ACCOUNT_ID) {
    // NOT a no-op. An absent credential means the state is unmeasured, and unmeasured is not clean.
    next = { ts: now, ok: false, scripts: 0, allowed: 0, enabled: 0, sig: "credential-missing",
      summary: "CF_WORKERS_READ_TOKEN / CF_ACCOUNT_ID unset -- workers.dev state UNMEASURED, not clean",
      error: "coverage credential unset" };
  } else {
    try {
      next = await sweepWorkersDev(env, now);
    } catch (e) {
      next = { ts: now, ok: false, scripts: 0, allowed: 0, enabled: 0, sig: "sweep-error",
        summary: `workers.dev coverage sweep FAILED: ${String(e)}`, error: String(e) };
    }
  }
  await env.MONITOR_STATE.put(COVERAGE_KEY, JSON.stringify(next), { expirationTtl: 86_400 });
  return { state: next, alertable: !next.ok };
}

/** Project the stored verdict into the run's result set, so /health and alerts both see it. */
function coverageResult(state: CoverageState | null, t: Tunables, now: number): Result {
  const base = { name: COVERAGE_CHECK_NAME, kind: "posture" as CheckKind,
    url: "https://api.cloudflare.com/client/v4/accounts/.../workers/scripts", status: null, expected: [] as number[] };
  if (!state) {
    return { ...base, ok: false, reason: "no workers.dev coverage verdict recorded yet -- state UNKNOWN, not clean" };
  }
  // Dead-man for the sweep itself: a verdict that stopped refreshing is not a passing verdict.
  if (now - state.ts > t.workersDevStaleMs) {
    return { ...base, ok: false, reason: `coverage verdict is STALE (${Math.round((now - state.ts) / 60_000)}m old) -- state UNKNOWN, not clean` };
  }
  return { ...base, ok: state.ok, reason: state.ok ? undefined : state.summary,
    note: state.ok ? undefined : "workers.dev is not covered by Access; see config/monitors.json workersDev" };
}

// --- CI schedule liveness (SCHED.ci, src/schedule.ts) -------------------------------------------
// Same shape as the workers.dev sweep: refreshed at most once per interval, projected into every
// run, and LOUD on every failure mode (missing credential, bad repo secret, HTTP error, counts
// that do not add up, a status filter that stopped measuring). The verdict text never names the
// watched repository.

interface ScheduleState {
  ts: number;
  ok: boolean;
  sig: string;
  summary: string;
  counts?: ScheduleCounts;
  error?: string;
}

const SCHEDULE_KEY = "ci-schedule";
const SCHEDULE_CHECK_NAME = "SCHED.ci";
const SCHEDULE_WINDOW_HOURS = 24;
const SCHEDULE_UA = "skyphusion-monitor/ci-schedule";

async function ghCount(token: string, repo: string, query: string, t: Tunables): Promise<number> {
  const body = await ghGet(token, `/repos/${repo}/actions/runs?${query}&per_page=1`, t);
  const n = (body as { total_count?: unknown }).total_count;
  if (typeof n !== "number") throw new Error("runs response carried no total_count");
  return n;
}

async function ghGet(token: string, path: string, t: Tunables): Promise<unknown> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), t.fetchTimeoutMs);
  try {
    const res = await fetch(`https://api.github.com${path}`, { signal: ctrl.signal, headers: {
      authorization: `Bearer ${token}`, accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", "user-agent": SCHEDULE_UA } });
    // The status only: a GitHub error body can echo the path, and the path names the repository.
    if (!res.ok) throw new Error(`GitHub API HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

/** Remove every occurrence of the watched repository (and its owner and name) from a message. */
export function scrubRepo(msg: string, repo: string): string {
  let out = msg;
  for (const part of [repo, ...repo.split("/")]) if (part) out = out.split(part).join("<repo>");
  return out;
}

export async function sweepSchedule(token: string, repo: string, t: Tunables, now: number): Promise<ScheduleState> {
  const since = new Date(now - SCHEDULE_WINDOW_HOURS * 3_600_000).toISOString().slice(0, 19) + "Z";
  const w = `created=${encodeURIComponent(">=" + since)}`;
  const [startupFailures, scheduledTotal, scheduledStartupFailures, sample] = await Promise.all([
    ghCount(token, repo, `${w}&status=startup_failure`, t),
    ghCount(token, repo, `${w}&event=schedule`, t),
    ghCount(token, repo, `${w}&event=schedule&status=startup_failure`, t),
    ghGet(token, `/repos/${repo}/actions/runs?per_page=100`, t),
  ]);
  const rows = (sample as { workflow_runs?: { conclusion?: unknown; created_at?: unknown }[] }).workflow_runs;
  if (!Array.isArray(rows)) throw new Error("runs sample carried no workflow_runs");
  const sinceMs = Date.parse(since);
  const sampleStartupFailuresInWindow = rows.filter((r) => r.conclusion === "startup_failure"
    && typeof r.created_at === "string" && Date.parse(r.created_at) >= sinceMs).length;
  const counts: ScheduleCounts = { startupFailures, scheduledTotal, scheduledStartupFailures, sampleStartupFailuresInWindow };
  const v = assessSchedule(counts, SCHEDULE_WINDOW_HOURS);
  return { ts: now, ok: v.ok, sig: v.sig, summary: v.summary, counts };
}

/** Current verdict, refreshed at most once per interval; `alertable` only on a run that re-swept. */
export async function scheduleVerdict(env: Env, t: Tunables, now: number): Promise<{ state: ScheduleState; alertable: boolean }> {
  const raw = await env.MONITOR_STATE.get(SCHEDULE_KEY);
  const prev = raw ? JSON.parse(raw) as ScheduleState : null;
  if (prev && now - prev.ts < t.scheduleSweepIntervalMs) return { state: prev, alertable: false };
  const repo = parseRepo(env.GH_SCHEDULE_REPO);
  let next: ScheduleState;
  if (!env.GH_ACTIONS_READ_TOKEN || !repo) {
    next = { ts: now, ok: false, sig: "credential-missing",
      summary: "CI schedule: GH_ACTIONS_READ_TOKEN or GH_SCHEDULE_REPO unset or malformed -- state UNMEASURED, not clean",
      error: "schedule credential unset" };
  } else {
    try {
      next = await sweepSchedule(env.GH_ACTIONS_READ_TOKEN, repo, t, now);
    } catch (e) {
      // A runtime fetch error can carry the URL, and the URL names the repository: scrub it.
      const msg = scrubRepo(String(e), repo);
      next = { ts: now, ok: false, sig: "sweep-error", summary: `CI schedule sweep FAILED: ${msg}`, error: msg };
    }
  }
  await env.MONITOR_STATE.put(SCHEDULE_KEY, JSON.stringify(next), { expirationTtl: 86_400 * 2 });
  return { state: next, alertable: !next.ok };
}

export function scheduleResult(state: ScheduleState | null, t: Tunables, now: number): Result {
  const base = { name: SCHEDULE_CHECK_NAME, kind: "posture" as CheckKind,
    url: "https://api.github.com/repos/.../actions/runs", status: null, expected: [] as number[] };
  if (!state) return { ...base, ok: false, reason: "no CI schedule verdict recorded yet -- state UNKNOWN, not clean" };
  if (now - state.ts > t.scheduleStaleMs) {
    return { ...base, ok: false, reason: `CI schedule verdict is STALE (${Math.round((now - state.ts) / 60_000)}m old) -- state UNKNOWN, not clean` };
  }
  return { ...base, ok: state.ok, reason: state.ok ? undefined : state.summary };
}

// --- Azure resource age sweep (AZURE.age, src/azure-age.ts) -------------------------------------
// Pages and pings on its own, so that it does not depend on anything else in the run.
async function resourceAge(env: Env, t: Tunables, now: number): Promise<{ results: Result[]; sendFailed: boolean }> {
  const { state, sendFailed } = await runResourceAge(env,
    { maxMinutes: t.azureAgeMaxMinutes, intervalMs: t.azureAgeSweepIntervalMs }, now, { notify, ping: pingDeadman });
  if (!state) return { results: [], sendFailed };
  return { sendFailed, results: [{ name: AGE_CHECK_NAME, kind: "posture", url: "https://management.azure.com/...",
    status: null, expected: [], ok: state.ok, reason: state.ok ? undefined : state.summary }] };
}

// --- Open conformance round (ROUND.open, src/conformance-round.ts) ------------------------------
// Pages and pings on its own, as the resource age sweep does.
async function openRound(env: Env, now: number): Promise<{ results: Result[]; sendFailed: boolean }> {
  const { state, sendFailed } = await runRoundCheck(env, now, { notify, ping: pingDeadman });
  if (!state) return { results: [], sendFailed };
  return { sendFailed, results: [{ name: ROUND_CHECK_NAME, kind: "posture", url: "https://r2.cloudflarestorage.com/...",
    status: null, expected: [], ok: state.ok, reason: state.ok ? undefined : state.summary }] };
}

export default {
  async scheduled(_e: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const t = tunables(env);
    const now = Date.now();
    // FIRST: before the config gate and before every probe, so none of them can stop it.
    const age = await resourceAge(env, t, now);
    const round = await openRound(env, now);
    const { checks, errors } = loadChecks();
    const { errors: policyErrors } = loadWorkersDevPolicy();
    const configErrors = [...errors, ...policyErrors];
    if (configErrors.length) { await recordConfigFailure(env, configErrors); return; } // fail closed, no dead-man ping
    // Awaited, not waitUntil: its verdict is part of THIS run's result set.
    const coverage = await coverageVerdict(env, t, now);
    const schedule = await scheduleVerdict(env, t, now);
    const results = [...await runAll(checks, t), coverageResult(coverage.state, t, now), scheduleResult(schedule.state, t, now), ...age.results, ...round.results];
    const fails = results.filter(r => !r.ok);
    // AZURE.age and ROUND.open have already sent their own pages.
    const alertFails = fails.filter(f => (f.name !== COVERAGE_CHECK_NAME || coverage.alertable)
      && (f.name !== SCHEDULE_CHECK_NAME || schedule.alertable) && f.name !== AGE_CHECK_NAME && f.name !== ROUND_CHECK_NAME);
    // fc#2079. AWAITED, not waitUntil: the dead-man decision below depends on whether the
    // page actually landed, so the send cannot be fire-and-forget any more.
    //
    // Two ways to be mute, and both count: no transport configured at all, and a transport
    // that refused this send. The first is checked unconditionally, because a monitor whose
    // channel is unset is already broken on a quiet day and must not wait for an outage to
    // discover it.
    //
    // monitor#100: a run that attempts no send reads the PERSISTED outcome of the last one, so a
    // dead channel stays mute (and the ping stays withheld) on every run, not only the run that
    // happened to page. The daily getMe probe runs first so a revoked token surfaces on a quiet day.
    await probeAlertTransport(env, now);
    const sent = alertFails.length > 0 ? await alert(env, alertFails) : null;
    const alertingMute = !alertTransport(env) || age.sendFailed || round.sendFailed || (sent === null ? (await readDelivery(env))?.ok === false : !sent);
    ctx.waitUntil(recordRun(env, results, alertingMute));
    ctx.waitUntil(recordHistory(env, results, now));
    ctx.waitUntil(maybeCheckCerts(env, t, now)); // monitor#3 part 2: daily-gated inside
    // scheduled dead-man (monitor#3 part 1): reaching here means the cron FIRED and the run
    // COMPLETED -> ping the HC.io check so it does not page. This signals MONITOR liveness,
    // NOT check health -- surface failures are already handled by alert()/ntfy + /health RED;
    // conflating them into the dead-man would double-page and muddy the 'is the monitor alive'
    // signal. No-op until the secret is set; only ever GET the hc-ping host (SSRF guard, same
    // as email()). If runAll() ever throws, scheduled() rejects BEFORE this -> no ping -> HC.io
    // pages, which is exactly right (the monitor broke).
    //
    // fc#2079: SUPPRESS the ping when alerting is mute. This is the whole mechanism. A dead-man
    // that keeps pinging while the alert channel is dead is the arriving-but-unwatched state:
    // the monitor looks alive and can tell nobody anything. Withholding the ping makes the
    // INDEPENDENT observer (HC.io, a separate failure domain that does not share our fate)
    // page about the monitor itself. A self-check cannot detect the class where the instrument
    // that would report the failure is the one that failed, so the second observer does it.
    // Trim before the guard, as pingDeadman does: a secret with a stray leading space or
    // newline must not skip the ping. A skip is never silent: the dead-man's own credential
    // is the one link no other observer covers, so say which case it was (never the value).
    const cronPing = (env.HC_CRON_PING_URL ?? "").trim();
    if (alertingMute) {
      console.log("cron dead-man ping SUPPRESSED: alert transport is mute (HC.io should page)");
    } else if (!cronPing) {
      console.log("cron dead-man ping SKIPPED: HC_CRON_PING_URL is unset");
    } else if (!cronPing.startsWith("https://hc-ping.com/")) {
      console.log("cron dead-man ping SKIPPED: HC_CRON_PING_URL is not an https://hc-ping.com/ URL");
    } else {
      ctx.waitUntil(pingDeadman(cronPing));
    }
    // fc#1272: delivery dead-man HC ping runs HERE, not in email(). See email() comment.
    ctx.waitUntil(flushDeadmanEmailPending(env));
  },
  async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext): Promise<void> {
    // Only the fleet pusher keeps the dead-man alive: defense-in-depth so a stray sender to
    // this (obscure) address cannot reset the timer and mask a real delivery outage.
    // Normalize From: CF may pass envelope MAIL FROM bare, lower/upper, or "Name <addr>".
    // Measured silent-fail (fleet-chezmoi#1272): msmtp+postfix 250 every 5 min to CF MX and
    // Email Routing still pointed here, but HC last_ping stuck -- first From-gate (#68),
    // then HC_DEADMAN_PING_URL trailing-newline / failed fetch with no observability.
    const wantFrom = normalizeEmailAddr(tunables(env).deadmanFrom);
    const envelopeFrom = normalizeEmailAddr(message.from);
    const headerFrom = normalizeEmailAddr(message.headers.get("from"));
    const fromOk = !!wantFrom && (envelopeFrom === wantFrom || headerFrom === wantFrom);
    if (!fromOk) {
      // Loud enough for wrangler tail; no PII beyond what the routing already carried.
      console.log("deadman email: refuse from gate", { envelopeFrom, headerFrom, wantFrom });
      return;
    }
    const url = (env.HC_DEADMAN_PING_URL ?? "").trim();
    // No-op until wired (secret unset); only ever GET the HC.io ping host (SSRF guard).
    if (!url || !url.startsWith("https://hc-ping.com/")) {
      console.log("deadman email: refuse bad or unset HC_DEADMAN_PING_URL", {
        set: !!env.HC_DEADMAN_PING_URL,
        len: (env.HC_DEADMAN_PING_URL ?? "").length,
      });
      return;
    }
    // CRITICAL (fc#1272): do NOT call hc-ping.com from email() (or any nested fetch
    // spawned by email(), including service bindings). Measured 2026-08-06:
    //   - email() -> hc-ping.com: 403 "Blocked, see .../ru-ip-block/"
    //   - email() -> public monitor URL: 522
    //   - fetch()/scheduled() -> same secret URL: 200
    // Email-event colos egress via IPs Healthchecks classifies as blocked. Mark
    // pending; scheduled() (every 5 min) performs the real GET. Max lag ~= cron.
    console.log("deadman email: accept, pending scheduled HC ping", {
      to: normalizeEmailAddr(message.to),
    });
    // Await KV writes (do not waitUntil): scheduled() must not race a late put that
    // rewrites last back to pending:true after a successful flush.
    await env.MONITOR_STATE.put("deadman-email-pending", "1", { expirationTtl: 7_200 });
    await env.MONITOR_STATE.put(
      "deadman-email-last",
      JSON.stringify({
        ts: Date.now(),
        from: envelopeFrom || headerFrom,
        to: normalizeEmailAddr(message.to),
        pending: true,
      }),
      { expirationTtl: 86_400 * 7 },
    );
  },
  async fetch(req: Request, env: Env): Promise<Response> {
    const t = tunables(env);
    const url = new URL(req.url);
    // monitor#133: FAIL CLOSED by host. The full route table (/health, the gated /run, the
    // dead-man relay, any later route) answers ONLY on the named monitor host. Every other host,
    // status.skyphusion.org included, gets the two public status paths and 404 elsewhere. An
    // unset or mistyped MONITOR_HOST therefore shrinks the surface; it never widens it.
    // (ernst, ERNST-MON160 finding 1: the previous rule limited only an exact STATUS_HOST match,
    // so a trailing-dot host reached /health.)
    if (!isMonitorHost(url.hostname, env)) {
      if (url.pathname === "/" || url.pathname === "/api/status.json") {
        return await statusResponse(env, t, url.pathname === "/api/status.json", req.method);
      }
      return new Response("not found", { status: 404, headers: { "cache-control": "public, max-age=60" } });
    }
    if (url.pathname === "/health") {
      // Gatus polls this: 200 = healthy, 503 = monitor stale (cron stopped = dead-man)
      // or the last run had failures. Counts only -- never leak check names.
      const { checks, errors } = loadChecks();
      const { errors: policyErrors } = loadWorkersDevPolicy();
      const raw = await env.MONITOR_STATE.get("last-run");
      const h: Record<string, unknown> = { service: "skyphusion-monitor", checks: checks.length, configValid: !errors.length && !policyErrors.length };
      if (!raw) return Response.json({ ...h, ok: false, reason: "no run recorded yet" }, { status: 503, headers: { "cache-control": "no-store" } });
      const last = JSON.parse(raw) as { ts: number; checks: number; failures: number; posture?: number; configError?: boolean; alertingMute?: boolean };
      const ageMs = Date.now() - last.ts;
      const stale = ageMs > t.healthStaleMs;
      // Gatus polls ok/sick. Any check failure (uptime OR posture) must flip the board;
      // posture alone is wrong: `(posture ?? failures)` stays 0 when posture is 0 and
      // failures is 2 (?? only substitutes for null/undefined). Issue #58 / fc#1194 theme.
      const sick = isSickFromLastRun(last);
      const ok = !stale && !sick;
      // cert-expiry (monitor#3 part 2): INFO-ONLY, never flips /health status. Counts/days only,
      // no zone names (same never-leak-check-names rule as above).
      const certRaw = await env.MONITOR_STATE.get("cert-check");
      const cert = certRaw ? (() => { const c = JSON.parse(certRaw) as CertState;
        return { soonestDays: c.soonestDays ?? null, warned: c.warned ?? 0, notifyFailed: !!c.notifyFailed, probeError: !!c.error, ageSec: Math.round((Date.now() - c.ts) / 1000) }; })() : null;
      // workers.dev coverage (fc#1194): COUNTS + verdict only. The summary names scripts, so it
      // stays out of this response exactly like check names and zone names do.
      const covRaw = await env.MONITOR_STATE.get(COVERAGE_KEY);
      const coverage = covRaw ? (() => { const c = JSON.parse(covRaw) as CoverageState;
        return { ok: c.ok, scripts: c.scripts, allowed: c.allowed, enabled: c.enabled, probeError: !!c.error,
          ageSec: Math.round((Date.now() - c.ts) / 1000) }; })() : null;
      // CI schedule liveness: verdict word and counts only, never the watched repository.
      const schRaw = await env.MONITOR_STATE.get(SCHEDULE_KEY);
      const ciSchedule = schRaw ? (() => { const s = JSON.parse(schRaw) as ScheduleState;
        return { ok: s.ok, sig: s.sig, startupFailures: s.counts?.startupFailures ?? null,
          scheduledTotal: s.counts?.scheduledTotal ?? null, probeError: !!s.error,
          ageSec: Math.round((Date.now() - s.ts) / 1000) }; })() : null;
      // Resource age: verdict only. The summary names resources, so it stays out.
      const ageRaw = await env.MONITOR_STATE.get(AGE_STATE_KEY);
      const resourceAgeHealth = ageRaw ? (() => { const a = JSON.parse(ageRaw) as AgeState;
        return { ok: a.ok, failedReads: a.fails, ageSec: Math.round((Date.now() - a.ts) / 1000) }; })() : null;
      // Open marker count and verdict only, under a name that says nothing about what is counted.
      const roundRaw = await env.MONITOR_STATE.get(ROUND_STATE_KEY);
      const watch = roundRaw ? (() => {
        try {
          const r = JSON.parse(roundRaw) as RoundState;
          return { ok: r.ok, count: r.open, failedReads: r.fails, ageSec: Math.round((Date.now() - r.ts) / 1000) };
        } catch {
          return { ok: false }; // a stored value that cannot be read is not green, and not a 500
        }
      })() : null;
      // fc#2079: `alerting` is reported as a plain word so a reader cannot mistake a mute
      // channel for a quiet estate. Counts only, no names, same rule as everything else here.
      return Response.json({ ...h, ok, lastRunTs: last.ts, ageSec: Math.round(ageMs / 1000), failures: last.failures, posture: last.posture ?? 0, stale, sick, configError: !!last.configError, alerting: last.alertingMute ? "mute" : "ok", cert, coverage, ciSchedule, resourceAge: resourceAgeHealth, watch },
        { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } });
    }
    // fc#1272: HC ping from fetch context (email() cannot hit hc-ping.com -- RU-IP block
    // on email-event egress). Gated by x-deadman-relay = sha12(HC_DEADMAN_PING_URL); knowing
    // the header without the ping URL is useless, and knowing the URL already allows pings.
    if (url.pathname === "/internal/deadman-hc-ping" && req.method === "POST") {
      const raw = stripTrailingSlashes((env.HC_DEADMAN_PING_URL ?? "").trim());
      if (!raw) return Response.json({ ok: false, err: "unset" }, { status: 503 });
      const want = await sha12(raw);
      if (req.headers.get("x-deadman-relay") !== want) {
        return new Response("forbidden", { status: 403 });
      }
      const ping = await pingDeadman(raw);
      return Response.json(ping, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/run") {
      if (!env.RUN_KEY || url.searchParams.get("key") !== env.RUN_KEY) return new Response("forbidden", { status: 403 });
      const { checks, errors } = loadChecks();
      const { errors: policyErrors } = loadWorkersDevPolicy();
      const configErrors = [...errors, ...policyErrors];
      if (configErrors.length) { await recordConfigFailure(env, configErrors); return Response.json({ configErrors }, { status: 500 }); }
      const now = Date.now();
      const age = await resourceAge(env, t, now);
      const round = await openRound(env, now);
      const coverage = await coverageVerdict(env, t, now);
      const schedule = await scheduleVerdict(env, t, now);
      const results = [...await runAll(checks, t), coverageResult(coverage.state, t, now), scheduleResult(schedule.state, t, now), ...age.results, ...round.results];
      const fails = results.filter(r => !r.ok);
      const alertFails = fails.filter(f => (f.name !== COVERAGE_CHECK_NAME || coverage.alertable)
        && (f.name !== SCHEDULE_CHECK_NAME || schedule.alertable) && f.name !== AGE_CHECK_NAME && f.name !== ROUND_CHECK_NAME);
      const alertingMute = !alertTransport(env) || age.sendFailed || round.sendFailed || (alertFails.length > 0 && !(await alert(env, alertFails)));
      await recordRun(env, results, alertingMute);
      await recordHistory(env, results, now);
      return Response.json({ failures: fails.length, alertingMute, results }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/" || url.pathname === "/api/status.json") {
      return await statusResponse(env, t, url.pathname === "/api/status.json", req.method);
    }
    return new Response("skyphusion-monitor", { status: 200 });
  },
};

/** Lower-case, and strip trailing dots: "Monitor.Example." and "monitor.example" are one host. */
export function normalizeHost(h: string): string {
  let s = h.trim().toLowerCase();
  while (s.endsWith(".")) s = s.slice(0, -1);
  return s;
}

/** True only for the named monitor host. Unset MONITOR_HOST = no host gets the full routes. */
export function isMonitorHost(hostname: string, env: Env): boolean {
  const want = normalizeHost(env.MONITOR_HOST ?? "");
  return !!want && normalizeHost(hostname) === want;
}

// monitor#133: the public status page and its JSON. GET/HEAD only.
// Caching, stated exactly: `cache-control: max-age=60` is a BROWSER cache; a Worker response
// is not stored at the Cloudflare edge by that header. The KV read uses `cacheTtl: 60`, so each
// Cloudflare location holds the value up to 60 seconds and most visitors do not reach central
// KV. The page can lag the last run by up to that minute, well inside the stale window.
async function statusResponse(env: Env, t: Tunables, json: boolean, method: string): Promise<Response> {
  if (method !== "GET" && method !== "HEAD") return new Response("method not allowed", { status: 405, headers: { allow: "GET, HEAD" } });
  const { page } = loadStatusPage();
  if (!page) return new Response("skyphusion-monitor", { status: 200 });
  const now = Date.now();
  const s = summarize(page, parseHistory(await env.MONITOR_STATE.get(HISTORY_KEY, { cacheTtl: 60 })), now, t.healthStaleMs);
  const common = { "cache-control": "public, max-age=60", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
  if (json) {
    return Response.json(s, { headers: { ...common, "access-control-allow-origin": "*" } });
  }
  return new Response(renderStatusPage(s, REPO_URL), {
    headers: { ...common, "content-type": "text/html; charset=utf-8", "content-security-policy": STATUS_CSP },
  });
}
