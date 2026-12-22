// Azure resource age sweep (AZURE.age, monitor#184).
//
// Reads ONE resource group and goes red when a short-lived resource outlives its limit, when a
// type that is not on the list appears, or when the group cannot be read. Read-only: it never
// deletes. Resource names and tags are not used to excuse anything.
//
// The dead-man ping of this check means "the check works". It is sent only after the whole list
// was read and every entry was checked. A red group that was read correctly still pings; the alert
// channel carries the red.
//
// This repository is PUBLIC and the group is private: every identifier comes from a secret, and no
// error text, log line or alert carries a URL, the subscription, the tenant or the group name.
import type { Env } from "./env";

const ARM = "https://management.azure.com/";
const LOGIN = "https://login.microsoftonline.com/";
const API_QUERY = "api-version=2021-04-01&$expand=createdTime";
const MAX_PAGES = 50;
/** One deadline for the whole read, so a slow API cannot hold up the rest of the cron run. */
const READ_DEADLINE_MS = 30_000;
/** A failed read turns the check red on this many failures in a row. */
export const UNREADABLE_AFTER = 3;
/** A standing red is paged again this often. */
const REPAGE_MS = 3_600_000;
/** Cron runs are not exactly 5 minutes apart; without slack a sweep slips a whole run. */
const INTERVAL_SLACK_MS = 30_000;
export const AGE_STATE_KEY = "azure-resource-age";
export const AGE_CHECK_NAME = "AZURE.age";

/** Stays for good: no age limit. */
const STATIC_TYPES = new Set([
  "microsoft.network/virtualnetworks",
  "microsoft.network/networksecuritygroups",
  "microsoft.compute/galleries",
  "microsoft.compute/galleries/images",
  "microsoft.compute/galleries/images/versions",
]);
/** Short-lived: must be gone within the limit. Any type in neither set is red at any age. */
const AGED_TYPES = new Set([
  "microsoft.compute/virtualmachines",
  "microsoft.compute/virtualmachines/extensions",
  "microsoft.compute/disks",
  "microsoft.network/networkinterfaces",
  "microsoft.network/publicipaddresses",
]);

export interface Resource { type: string; name: string; createdTime?: unknown }

export interface Assessment {
  /** One line per old or unexpected resource. */
  alarms: string[];
  /** One line per short-lived resource with no usable creation time: it could not be checked. */
  undated: string[];
  /** Which resources are wrong, without their ages, so a standing failure is recognisable. */
  sig: string;
}

export function assessResources(resources: Resource[], maxMinutes: number, now: number): Assessment {
  const alarms: string[] = [];
  const undated: string[] = [];
  const who: string[] = [];
  for (const r of resources) {
    const kind = r.type.toLowerCase();
    if (STATIC_TYPES.has(kind)) continue;
    if (!AGED_TYPES.has(kind)) {
      alarms.push(`unexpected resource type ${r.type}: ${r.name}`);
      who.push(`${kind}/${r.name}`);
      continue;
    }
    // A time with no zone would be read as local time, so it does not count as a time.
    const stamp = typeof r.createdTime === "string" && /(Z|[+-]\d{2}:\d{2})$/.test(r.createdTime)
      ? Date.parse(r.createdTime.replace(/\.\d+/, "")) : Number.NaN;
    if (!Number.isFinite(stamp)) {
      undated.push(`${r.type} ${r.name} has no creation time`);
      who.push(`${kind}/${r.name}`);
      continue;
    }
    const age = (now - stamp) / 60_000;
    if (age > maxMinutes) {
      alarms.push(`${r.type} ${r.name} is ${Math.floor(age)} minutes old (limit ${maxMinutes})`);
      who.push(`${kind}/${r.name}`);
    }
  }
  return { alarms, undated, sig: who.sort().join(",") };
}

interface AgeConfig {
  tenant: string; clientId: string; clientSecret: string; subscription: string; group: string; pingUrl: string;
}

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const GROUP = /^[A-Za-z0-9_().-]{0,89}[A-Za-z0-9_()-]$/;

/** The configuration, or the NAMES of the secrets that are missing or malformed (never values). */
export function ageConfig(env: Env): AgeConfig | { bad: string[] } {
  const v = (s: string | undefined) => (s ?? "").trim();
  const c: AgeConfig = {
    tenant: v(env.AZURE_AGE_TENANT_ID), clientId: v(env.AZURE_AGE_CLIENT_ID),
    clientSecret: v(env.AZURE_AGE_CLIENT_SECRET), subscription: v(env.AZURE_AGE_SUBSCRIPTION_ID),
    group: v(env.AZURE_AGE_RESOURCE_GROUP), pingUrl: v(env.AZURE_AGE_PING_URL),
  };
  const bad: string[] = [];
  if (!GUID.test(c.tenant)) bad.push("AZURE_AGE_TENANT_ID");
  if (!GUID.test(c.clientId)) bad.push("AZURE_AGE_CLIENT_ID");
  if (!c.clientSecret) bad.push("AZURE_AGE_CLIENT_SECRET");
  if (!GUID.test(c.subscription)) bad.push("AZURE_AGE_SUBSCRIPTION_ID");
  if (!GROUP.test(c.group)) bad.push("AZURE_AGE_RESOURCE_GROUP");
  if (!c.pingUrl.startsWith("https://hc-ping.com/")) bad.push("AZURE_AGE_PING_URL");
  return bad.length ? { bad } : c;
}

/** Its message is written here, so it is safe to show. Anything else is reduced to its name. */
class ReadError extends Error {}

async function call(step: string, url: string, init: RequestInit, signal: AbortSignal): Promise<unknown> {
  try {
    // redirect manual: the credential must not follow a redirect anywhere.
    const res = await fetch(url, { ...init, signal, redirect: "manual" });
    if (!res.ok) throw new ReadError(`${step}: HTTP ${res.status}`);
    return await res.json();
  } catch (e) {
    if (e instanceof ReadError) throw e;
    // A runtime fetch error can carry the URL, and the URL names the group.
    throw new ReadError(`${step}: ${e instanceof Error ? e.name : "failed"}`);
  }
}

/** Every resource in the group, or a throw. A partial list is never returned. */
async function listResources(c: AgeConfig): Promise<Resource[]> {
  const signal = AbortSignal.timeout(READ_DEADLINE_MS);
  const login = await call("login", `${LOGIN}${c.tenant}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: c.clientId,
      client_secret: c.clientSecret, scope: `${ARM}.default` }).toString(),
  }, signal);
  const token = (login as { access_token?: unknown } | null)?.access_token;
  if (typeof token !== "string" || !token) throw new ReadError("login: no access token");

  const out: Resource[] = [];
  let url = `${ARM}subscriptions/${c.subscription}/resourceGroups/${encodeURIComponent(c.group)}/resources?${API_QUERY}`;
  for (let page = 1; url; page++) {
    if (page > MAX_PAGES) throw new ReadError(`list: more than ${MAX_PAGES} pages`);
    // The token goes to this host and no other, whatever a response says.
    if (!url.startsWith(ARM)) throw new ReadError("list: next page link leaves the management host");
    const body = await call("list", url, { method: "GET", headers: { authorization: `Bearer ${token}` } }, signal) as
      { value?: unknown; nextLink?: unknown } | null;
    if (!Array.isArray(body?.value)) throw new ReadError("list: response carried no list");
    for (const r of body.value as (Partial<Resource> | null)[]) {
      if (typeof r?.type !== "string" || typeof r.name !== "string") throw new ReadError("list: entry with no type or name");
      out.push(r as Resource);
    }
    const next = body.nextLink;
    if (next !== undefined && next !== null && typeof next !== "string") throw new ReadError("list: bad next page link");
    url = next ?? "";
  }
  return out;
}

export interface AgeState {
  ts: number;
  ok: boolean;
  /** Includes resource names: KV, the alert channel and the gated /run only, never /health. */
  summary: string;
  sig: string;
  /** Failed reads in a row. */
  fails: number;
  /** A complete read has happened at least once, so there is a verdict that a failure can hold. */
  read: boolean;
  pagedSig?: string;
  pagedTs?: number;
}

export interface AgeDeps {
  notify: (env: Env, title: string, body: string, urgent: boolean, tags: string) => Promise<boolean>;
  ping: (url: string) => Promise<{ ok: boolean; status?: number; err?: string }>;
}

export interface AgeOptions { maxMinutes: number; intervalMs: number }

async function readState(env: Env): Promise<AgeState | null> {
  try {
    const raw = await env.MONITOR_STATE.get(AGE_STATE_KEY);
    return raw ? JSON.parse(raw) as AgeState : null;
  } catch {
    console.log("resource age: state NOT read");
    return null; // no prior verdict: a failed read is then red at once
  }
}

/**
 * Run the sweep if it is due, page if needed, ping if the check completed. Never throws: nothing
 * here may stop the rest of the cron run, and nothing in the rest of the run may stop this.
 * Returns null state only when the check is switched off.
 */
export async function runResourceAge(env: Env, o: AgeOptions, now: number, deps: AgeDeps):
  Promise<{ state: AgeState | null; sendFailed: boolean }> {
  if ((env.AZURE_AGE_CHECK ?? "").trim() === "off") return { state: null, sendFailed: false };
  const prev = await readState(env);
  if (prev && now - prev.ts < o.intervalMs - INTERVAL_SLACK_MS) return { state: prev, sendFailed: false };

  let next: AgeState;
  let pingUrl = "";
  const c = ageConfig(env);
  if ("bad" in c) {
    next = { ts: now, ok: false, sig: `config:${c.bad.join(",")}`, fails: prev?.fails ?? 0, read: false,
      summary: `state UNKNOWN: secret(s) unset or malformed: ${c.bad.join(", ")}` };
  } else {
    try {
      const resources = await listResources(c);
      const a = assessResources(resources, o.maxMinutes, now);
      const lines = [...a.alarms, ...a.undated];
      next = { ts: now, ok: lines.length === 0, sig: a.sig, fails: 0, read: true,
        summary: lines.length ? lines.join("\n") : `${resources.length} resource(s), none over the limit` };
      if (!a.undated.length) pingUrl = c.pingUrl; // every entry was checked
    } catch (e) {
      const fails = (prev?.fails ?? 0) + 1;
      const why = e instanceof ReadError ? e.message : "read failed";
      console.log("resource age: read FAILED", { fails, why });
      next = prev?.read && fails < UNREADABLE_AFTER
        ? { ...prev, ts: now, fails } // hold the last verdict: green stays green, red stays red
        : { ts: now, ok: false, sig: "unreadable", fails, read: prev?.read ?? false,
          summary: `the group cannot be read (${fails} failure(s) in a row): ${why}` };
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
      sendFailed = !(await deps.notify(env, `${AGE_CHECK_NAME}: resource age alarm`, next.summary, true, "rotating_light,cloud"));
      if (!sendFailed) { next.pagedSig = next.sig; next.pagedTs = now; }
    }
  }

  try {
    await env.MONITOR_STATE.put(AGE_STATE_KEY, JSON.stringify(next));
  } catch {
    console.log("resource age: state NOT recorded");
  }

  if (pingUrl) {
    const p = await deps.ping(pingUrl);
    if (!p.ok) console.log("resource age: dead-man ping FAILED", { status: p.status });
  }
  return { state: next, sendFailed };
}
