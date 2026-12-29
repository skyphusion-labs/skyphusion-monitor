// Open conformance round (ROUND.open, skyphusion-labs/pagefeather#4764).
//
// pagefeather writes one marker object for each conformance round, `run/open/<run id>`, in a bucket
// that holds only markers. Its COLLECT job deletes it. This check reads that bucket from outside
// GitHub Actions and goes red when a marker is past its time. It only reads (GET): it never acts.
//
// Green has one meaning: the canary object was read, the list is complete, and every marker was read
// and is inside its time. Everything else is red or is "could not measure", which is red too.
//
// The marker is untrusted data. No byte of it reaches an alert, a log or the state: only fixed text,
// a run id that matched the pattern, and integers.
//
// This repository is PUBLIC: the endpoint (it names the account) and the credential are secrets.
import type { Env } from "./env";

export const BUCKET = "pf-conformance-open";
const CANARY_KEY = "run/canary";
const PREFIX = "run/open/";
/**
 * A marker older than this (by its upload time) is overdue even when its deadline says later.
 * The same number is MAX_OPEN_S in pagefeather, tests/conformance/round/marker.py: change both.
 */
export const MAX_OPEN_S = 93600;
/** The grace after a deadline: the lead duty in docs/runbooks/conformance.md of pagefeather. */
const GRACE_S = 3600;
/** One round leaves one marker. More than this is not read, and counts as a list that is not complete. */
const MAX_MARKERS = 10;
/** A marker is about 60 bytes. A larger one is not read. */
const MAX_BODY = 200;
const MAX_LIST_BYTES = 64_000;
/** The only body that pagefeather writes: compact JSON, sorted keys, an integer of 10 digits. */
const BODY = /^\{"deadline":([1-9]\d{9}),"run_id":"(run[0-9a-f]{12})"\}$/;
const RUN_ID = /^run[0-9a-f]{12}$/;
const READ_DEADLINE_MS = 30_000;
/** A failed read turns the check red on this many failures in a row. */
export const UNREADABLE_AFTER = 3;
const REPAGE_MS = 3_600_000;
const INTERVAL_MS = 600_000;
/** Cron runs are not exactly 5 minutes apart; without slack a sweep slips a whole run. */
const INTERVAL_SLACK_MS = 30_000;
export const ROUND_STATE_KEY = "conformance-round";
export const ROUND_CHECK_NAME = "ROUND.open";
const RUNBOOK = 'Runbook: docs/runbooks/conformance.md in pagefeather, "The open-round marker".';

interface RoundConfig { endpoint: string; keyId: string; secret: string; pingUrl: string }

/** The configuration, or the NAMES of the secrets that are missing or malformed (never values). */
export function roundConfig(env: Env): RoundConfig | { bad: string[] } {
  const v = (s: string | undefined) => (s ?? "").trim();
  const c: RoundConfig = {
    endpoint: v(env.CONFORMANCE_OPEN_R2_ENDPOINT), keyId: v(env.CONFORMANCE_OPEN_R2_ACCESS_KEY_ID),
    secret: v(env.CONFORMANCE_OPEN_R2_SECRET_ACCESS_KEY), pingUrl: v(env.CONFORMANCE_OPEN_PING_URL),
  };
  const bad: string[] = [];
  // The signed request goes to an R2 account host and no other.
  if (!/^https:\/\/[0-9a-f]{32}\.r2\.cloudflarestorage\.com$/.test(c.endpoint)) bad.push("CONFORMANCE_OPEN_R2_ENDPOINT");
  if (!/^[0-9a-f]{32}$/.test(c.keyId)) bad.push("CONFORMANCE_OPEN_R2_ACCESS_KEY_ID");
  if (!/^[0-9a-f]{64}$/.test(c.secret)) bad.push("CONFORMANCE_OPEN_R2_SECRET_ACCESS_KEY");
  if (!c.pingUrl.startsWith("https://hc-ping.com/")) bad.push("CONFORMANCE_OPEN_PING_URL");
  return bad.length ? { bad } : c;
}

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const bytes = (s: string) => new TextEncoder().encode(s);
const sha256 = async (s: string) => hex(await crypto.subtle.digest("SHA-256", bytes(s)));
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, bytes(data));
}

/** AWS Signature Version 4 for a GET with no body. */
export async function signedHeaders(url: URL, keyId: string, secret: string, region: string, date: Date):
  Promise<Record<string, string>> {
  const amz = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amz.slice(0, 8);
  const query = [...url.searchParams].map(([k, val]) => `${rfc3986(k)}=${rfc3986(val)}`).sort().join("&");
  const signed = "host;x-amz-content-sha256;x-amz-date";
  const canonical = `GET\n${url.pathname}\n${query}\nhost:${url.host}\nx-amz-content-sha256:${EMPTY_SHA256}\nx-amz-date:${amz}\n\n${signed}\n${EMPTY_SHA256}`;
  const scope = `${day}/${region}/s3/aws4_request`;
  let key: ArrayBuffer | Uint8Array = bytes(`AWS4${secret}`);
  for (const part of [day, region, "s3", "aws4_request"]) key = await hmac(key, part);
  const signature = hex(await hmac(key, `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${await sha256(canonical)}`));
  return {
    "x-amz-date": amz,
    "x-amz-content-sha256": EMPTY_SHA256,
    authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  };
}

/** A read that did not answer. Its message is written here, so it is safe to show. */
class ReadError extends Error {}
/** An answer that is read and is wrong. Red at once: it does not wait for more failures. */
class Refused extends Error {}

/** The body up to `cap` bytes, or null when it is larger. */
async function readCapped(res: Response, cap: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return out + decoder.decode();
    size += value.byteLength;
    if (size > cap) { await reader.cancel(); return null; }
    out += decoder.decode(value, { stream: true });
  }
}

/** GET one object or the list. A 404 is null. Any other failure throws a ReadError. */
async function get(c: RoundConfig, step: string, path: string, cap: number, signal: AbortSignal):
  Promise<{ text: string | null } | null> {
  const url = new URL(`${c.endpoint}/${BUCKET}${path}`);
  try {
    const headers = await signedHeaders(url, c.keyId, c.secret, "auto", new Date());
    // redirect manual: the signed request must not follow a redirect anywhere.
    const res = await fetch(url.toString(), { method: "GET", headers, signal, redirect: "manual" });
    if (res.status === 404) return null;
    if (res.status !== 200) throw new ReadError(`${step}: HTTP ${res.status}`);
    return { text: await readCapped(res, cap) };
  } catch (e) {
    if (e instanceof ReadError) throw e;
    // A runtime fetch error can carry the URL, and the URL names the account.
    throw new ReadError(`${step}: ${e instanceof Error ? e.name : "failed"}`);
  }
}

interface Listed { key: string; uploaded: number; size: number }

/** Every object under run/open/, or a throw. A partial list is never returned. */
async function list(c: RoundConfig, signal: AbortSignal): Promise<Listed[]> {
  const query = new URLSearchParams({ "list-type": "2", "max-keys": String(MAX_MARKERS), prefix: PREFIX });
  const res = await get(c, "LIST_READ", `?${query}`, MAX_LIST_BYTES, signal);
  if (!res) throw new ReadError("LIST_READ: HTTP 404");
  const xml = res.text;
  if (xml === null || /<IsTruncated>true<\/IsTruncated>/.test(xml)) throw new Refused("LIST_TRUNCATED");
  const out: Listed[] = [];
  for (const [, item] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([^<]*)<\/Key>/.exec(item)?.[1];
    const uploaded = Date.parse(/<LastModified>([^<]*Z)<\/LastModified>/.exec(item)?.[1] ?? "");
    const size = Number(/<Size>(\d+)<\/Size>/.exec(item)?.[1] ?? Number.NaN);
    if (key === undefined || !Number.isFinite(uploaded) || !Number.isFinite(size)) throw new ReadError("LIST_READ: entry not understood");
    out.push({ key, uploaded: uploaded / 1000, size });
  }
  if (!xml.includes("<ListBucketResult") || !/<IsTruncated>false<\/IsTruncated>/.test(xml)
    || /<KeyCount>(\d+)<\/KeyCount>/.exec(xml)?.[1] !== String(out.length)) {
    throw new ReadError("LIST_READ: answer not understood");
  }
  return out;
}

export interface Sweep {
  /** One line for each marker past its time. */
  overdue: string[];
  /** One fixed line for each marker that could not be judged. */
  bad: string[];
  /** Which markers are wrong, without their ages, so a standing failure is recognisable. */
  sig: string;
  open: number;
}

/** Read the canary, the list and every marker, and judge them. Throws when that cannot be done. */
export async function sweepMarkers(c: RoundConfig, now: number): Promise<Sweep> {
  const signal = AbortSignal.timeout(READ_DEADLINE_MS);
  if (!(await get(c, "CANARY_READ", `/${CANARY_KEY}`, MAX_BODY, signal))) throw new Refused("CANARY_MISSING");
  const listed = await list(c, signal);
  const overdue: string[] = [];
  const bad: string[] = [];
  const who: string[] = [];
  let open = listed.length;
  const nowS = now / 1000;
  for (const item of listed) {
    const run = item.key.slice(PREFIX.length);
    if (!item.key.startsWith(PREFIX) || !RUN_ID.test(run)) {
      bad.push("MARKER_KEY_BAD: a key under run/open/ is not a run id");
      who.push("key");
      continue;
    }
    let text: string | null = null;
    if (item.size <= MAX_BODY) {
      const res = await get(c, "MARKER_READ", `/${item.key}`, MAX_BODY, signal);
      if (!res) { open--; continue; } // deleted between the list and the read: the round closed
      text = res.text;
    }
    const m = text === null ? null : BODY.exec(text);
    if (!m || m[2] !== run) {
      bad.push(`MARKER_BODY_BAD ${run}`);
      who.push(run);
      continue;
    }
    const deadline = Number(m[1]);
    if (nowS > Math.min(deadline + GRACE_S, item.uploaded + MAX_OPEN_S)) {
      const hours = (from: number) => Math.max(0, Math.floor((nowS - from) / 3600));
      overdue.push(`run ${run} is past its deadline: ${hours(deadline)} h past the written deadline, marker written ${hours(item.uploaded)} h ago`);
      who.push(run);
    }
  }
  return { overdue, bad, sig: who.sort().join(","), open };
}

export interface RoundState {
  ts: number;
  ok: boolean;
  /** Fixed text, run ids and integers. KV, the alert channel and the gated /run only. */
  summary: string;
  sig: string;
  /** Failed reads in a row. */
  fails: number;
  /** A complete read has happened at least once, so there is a verdict that a failure can hold. */
  read: boolean;
  /** Markers at the last complete read; null when that is not known. */
  open: number | null;
  pagedSig?: string;
  pagedTs?: number;
}

export interface RoundDeps {
  notify: (env: Env, title: string, body: string, urgent: boolean, tags: string) => Promise<boolean>;
  ping: (url: string) => Promise<{ ok: boolean; status?: number; err?: string }>;
}

async function readState(env: Env): Promise<RoundState | null> {
  try {
    const raw = await env.MONITOR_STATE.get(ROUND_STATE_KEY);
    return raw ? JSON.parse(raw) as RoundState : null;
  } catch {
    console.log("round check: state NOT read");
    return null; // no prior verdict: a failed read is then red at once
  }
}

const unmeasured = (why: string) => `could not measure: ${why}`;

/**
 * Run the sweep if it is due, page if needed, ping if the read was complete. Never throws: nothing
 * here may stop the rest of the cron run. Returns null state only when the check is switched off.
 */
export async function runRoundCheck(env: Env, now: number, deps: RoundDeps):
  Promise<{ state: RoundState | null; sendFailed: boolean }> {
  if ((env.CONFORMANCE_ROUND_CHECK ?? "").trim() === "off") return { state: null, sendFailed: false };
  const prev = await readState(env);
  if (prev && now - prev.ts < INTERVAL_MS - INTERVAL_SLACK_MS) return { state: prev, sendFailed: false };

  let next: RoundState;
  let pingUrl = "";
  const c = roundConfig(env);
  if ("bad" in c) {
    next = { ts: now, ok: false, sig: `config:${c.bad.join(",")}`, fails: prev?.fails ?? 0, read: false, open: null,
      summary: unmeasured(`secret(s) unset or malformed: ${c.bad.join(", ")}`) };
  } else {
    try {
      const s = await sweepMarkers(c, now);
      const lines = [...s.overdue, ...s.bad.map(unmeasured)];
      next = { ts: now, ok: lines.length === 0, sig: s.sig, fails: 0, read: true, open: s.open,
        summary: lines.length ? lines.join("\n") : `${s.open} marker(s), none past its time` };
      if (!s.bad.length) pingUrl = c.pingUrl; // every marker was judged
    } catch (e) {
      if (e instanceof Refused) {
        next = { ts: now, ok: false, sig: e.message, fails: 0, read: prev?.read ?? false, open: null, summary: unmeasured(e.message) };
      } else {
        const fails = (prev?.fails ?? 0) + 1;
        const why = e instanceof ReadError ? e.message : "read failed";
        console.log("round check: read FAILED", { fails, why });
        next = prev?.read && fails < UNREADABLE_AFTER
          ? { ...prev, ts: now, fails, open: null } // hold the last verdict; its marker count is old
          : { ts: now, ok: false, sig: "unreadable", fails, read: prev?.read ?? false, open: null,
            summary: unmeasured(`${why} (${fails} failure(s) in a row)`) };
      }
    }
  }

  let sendFailed = false;
  if (next.ok) {
    delete next.pagedSig;
    delete next.pagedTs;
  } else {
    next.pagedSig = prev?.pagedSig;
    next.pagedTs = prev?.pagedTs;
    if (next.sig !== prev?.pagedSig || now - (prev?.pagedTs ?? 0) >= REPAGE_MS) {
      // Recorded only once DELIVERED, so a failed send is tried again on the next sweep.
      sendFailed = !(await deps.notify(env, `${ROUND_CHECK_NAME}: conformance round alarm`, `${next.summary}\n${RUNBOOK}`, true, "rotating_light,hourglass"));
      if (!sendFailed) { next.pagedSig = next.sig; next.pagedTs = now; }
    }
  }

  try {
    await env.MONITOR_STATE.put(ROUND_STATE_KEY, JSON.stringify(next));
  } catch {
    console.log("round check: state NOT recorded");
    // The stored state is now old, and failures in a row cannot be counted. This run is red.
    next = { ...next, ok: false, summary: next.ok ? "could not record the state" : `${next.summary}\ncould not record the state` };
  }

  if (pingUrl) {
    const p = await deps.ping(pingUrl);
    if (!p.ok) console.log("round check: dead-man ping FAILED", { status: p.status });
  }
  return { state: next, sendFailed };
}
