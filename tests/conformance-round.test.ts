// ROUND.open (src/conformance-round.ts, skyphusion-labs/pagefeather#4764). Every test but the signing vector drives the
// real scheduled() handler against a fake R2, a fake alert channel and a fake ping host.
// MUST n is the control of that number in the security review on pagefeather#4764.
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { MAX_OPEN_S, signedHeaders } from "../src/conformance-round";

vi.mock("../src/config", async (orig) => ({
  ...(await orig<typeof import("../src/config")>()),
  loadChecks: () => ({ checks: [], errors: [] }),
}));

const ENDPOINT = `https://${"a".repeat(32)}.r2.cloudflarestorage.com`;
const KEY_ID = "b".repeat(32);
const SECRET = "c".repeat(64);
const PING = "https://hc-ping.com/round-check";
const TG = "https://tg.example.invalid";
const T0 = Date.parse("2026-01-02T00:00:00Z");
const S0 = T0 / 1000;
const MIN = 60_000;
const RUN = "run0123456789ab";

const marker = (run: string, deadline: number) => `{"deadline":${deadline},"run_id":"${run}"}`;

interface Obj { body: string; uploaded: number; size?: number; stream?: ReadableStream }
let bucket: Map<string, Obj>;
let fail: { canary?: number; list?: number; marker?: number; throwAll?: boolean };
let truncated: boolean;
let requests: { url: string; method: string }[];
let alerts: string[];
let pings: number;
let cronPings: number;
let alertStatus: number;
let store: ReturnType<typeof kv>;
let logs: string[];

function kv() {
  const m = new Map<string, string>();
  return {
    m,
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => { m.set(k, v); },
    delete: async (k: string) => { m.delete(k); },
  };
}

/** SigV4 as the server computes it, written apart from the code under test. */
function expectedAuthorization(url: URL, headers: Record<string, string>): string {
  const h = (k: string, d: string) => createHmac("sha256", k as never).update(d).digest();
  const amz = headers["x-amz-date"];
  const day = amz.slice(0, 8);
  const query = [...url.searchParams].map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).sort().join("&");
  const canonical = `GET\n${url.pathname}\n${query}\nhost:${url.host}\nx-amz-content-sha256:${headers["x-amz-content-sha256"]}\nx-amz-date:${amz}\n\nhost;x-amz-content-sha256;x-amz-date\n${headers["x-amz-content-sha256"]}`;
  const scope = `${day}/auto/s3/aws4_request`;
  const toSign = `AWS4-HMAC-SHA256\n${amz}\n${scope}\n${createHash("sha256").update(canonical).digest("hex")}`;
  let k: Buffer | string = `AWS4${SECRET}`;
  for (const part of [day, "auto", "s3", "aws4_request"]) k = h(k as string, part);
  return `AWS4-HMAC-SHA256 Credential=${KEY_ID}/${scope}, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=${createHmac("sha256", k).update(toSign).digest("hex")}`;
}

async function fakeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input);
  const { origin } = new URL(url);
  if (origin === TG) {
    if (url.endsWith("/getMe")) return Response.json({ ok: true });
    const text = String(JSON.parse(String(init?.body)).text);
    if (text.includes("ROUND.open")) alerts.push(text); // other posture checks alert too
    return new Response("{}", { status: alertStatus });
  }
  if (origin === "https://hc-ping.com") {
    if (url === PING) pings++; else cronPings++;
    return new Response("OK");
  }
  if (origin !== ENDPOINT) return new Response("no", { status: 599 });
  requests.push({ url, method: init?.method ?? "GET" });
  if (fail.throwAll) throw new TypeError(`fetch failed for ${url}`);
  const u = new URL(url);
  const headers = init?.headers as Record<string, string>;
  if (headers.authorization !== expectedAuthorization(u, headers)) return new Response("sig", { status: 403 });
  if (u.pathname === "/pf-conformance-open") {
    if (fail.list) return new Response("x", { status: fail.list });
    const prefix = u.searchParams.get("prefix")!;
    const max = Number(u.searchParams.get("max-keys"));
    const all = [...bucket].filter(([k]) => k.startsWith(prefix));
    const shown = all.slice(0, max);
    const items = shown.map(([k, o]) =>
      `<Contents><Key>${k.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</Key><LastModified>${new Date(o.uploaded * 1000).toISOString()}</LastModified><Size>${o.size ?? o.body.length}</Size></Contents>`).join("");
    return new Response(`<?xml version="1.0"?><ListBucketResult><Name>pf-conformance-open</Name><KeyCount>${shown.length}</KeyCount><IsTruncated>${truncated || all.length > max}</IsTruncated>${items}</ListBucketResult>`);
  }
  const key = decodeURIComponent(u.pathname.slice("/pf-conformance-open/".length));
  const status = key === "run/canary" ? fail.canary : fail.marker;
  if (status) return new Response("x", { status });
  const o = bucket.get(key);
  return o ? new Response(o.stream ?? o.body) : new Response("NoSuchKey", { status: 404 });
}

function env(over: Record<string, string | undefined> = {}): Env {
  return {
    TELEGRAM_API_BASE: TG,
    GATUS_TELEGRAM_BOT_TOKEN: "111:AAtest",
    GATUS_TELEGRAM_CHAT_ID: "12345",
    HC_CRON_PING_URL: "https://hc-ping.com/cron",
    MONITOR_STATE: store,
    AZURE_AGE_CHECK: "off",
    CONFORMANCE_OPEN_R2_ENDPOINT: ENDPOINT,
    CONFORMANCE_OPEN_R2_ACCESS_KEY_ID: KEY_ID,
    CONFORMANCE_OPEN_R2_SECRET_ACCESS_KEY: SECRET,
    CONFORMANCE_OPEN_PING_URL: PING,
    ...over,
  } as unknown as Env;
}

interface State { ok: boolean; summary: string; fails: number; open: number | null }
async function run(minute = 0, e: Env = env()): Promise<State> {
  vi.setSystemTime(T0 + minute * MIN);
  const pending: Promise<unknown>[] = [];
  await worker.scheduled({} as ScheduledEvent, e, { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext);
  await Promise.all(pending);
  return JSON.parse(store.m.get("conformance-round") ?? "null") as State;
}

const put = (runId: string, deadline: number, uploaded = S0) => bucket.set(`run/open/${runId}`, { body: marker(runId, deadline), uploaded });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  store = kv();
  bucket = new Map([["run/canary", { body: "canary", uploaded: S0 - 1000 }]]);
  fail = {}; truncated = false; requests = []; alerts = []; pings = 0; cronPings = 0; alertStatus = 200; logs = [];
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { logs.push(JSON.stringify(a)); });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("ROUND.open: the verdict", () => {
  it("signs as the published S3 example does", async () => {
    const h = await signedHeaders(new URL("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J"),
      "AKIAIOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "us-east-1", new Date("2013-05-24T00:00:00Z"));
    expect(h.authorization).toContain("Signature=34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  });

  it("is green and pings with a canary and no marker, and only reads: the canary and run/open/", async () => {
    const s = await run();
    expect(s).toMatchObject({ ok: true, open: 0 });
    expect(pings).toBe(1);
    expect(alerts).toEqual([]);
    expect(requests.map((r) => r.method)).toEqual(["GET", "GET"]);
    expect(new URL(requests[0].url).pathname).toBe("/pf-conformance-open/run/canary");
    expect(new URL(requests[1].url).searchParams.get("prefix")).toBe("run/open/");
  });

  it("is green for a marker inside its time and red one hour after its deadline", async () => {
    put(RUN, S0 + 600);
    expect(await run(0)).toMatchObject({ ok: true, open: 1 });
    expect((await run(70)).ok).toBe(true);
    const s = await run(80);
    expect(s).toMatchObject({ ok: false, open: 1 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain(RUN);
    expect(alerts[0]).toContain("past its deadline");
    expect(alerts[0]).toContain("docs/runbooks/conformance.md");
    expect(pings).toBe(3); // a red that was read completely still pings
    bucket.delete(`run/open/${RUN}`);
    expect((await run(90)).ok).toBe(true);
  });

  it("goes red on the upload time when the deadline says later (MAX_OPEN_S, the number of pagefeather)", async () => {
    expect(MAX_OPEN_S).toBe(93600);
    put(RUN, S0 + 10 * MAX_OPEN_S, S0 - MAX_OPEN_S + 300);
    expect((await run(0)).ok).toBe(true);
    expect((await run(10)).ok).toBe(false);
  });

  it("sweeps every 10 minutes and repeats a standing red each hour", async () => {
    put(RUN, S0 - 7200);
    await run(0); await run(5);
    expect(requests).toHaveLength(3); // canary, list, one marker: not due at minute 5
    await run(10); await run(50);
    expect(alerts).toHaveLength(1);
    await run(60);
    expect(alerts).toHaveLength(2);
  });

  it("a marker that goes away between the list and the read is not a failure", async () => {
    put(RUN, S0 + 600);
    fail.marker = 404;
    expect((await run()).ok).toBe(true);
  });
});

describe("MUST 6: could not measure is red, and never 'no open round'", () => {
  it("a missing canary is red at once with an empty list, also after a good read", async () => {
    await run(0);
    bucket.delete("run/canary");
    const s = await run(10);
    expect(s.ok).toBe(false);
    expect(s.summary).toContain("could not measure");
    expect(s.summary).toContain("CANARY_MISSING");
    expect(s.open).toBeNull();
    expect(pings).toBe(1);
  });

  it("a truncated list is red and sends no ping", async () => {
    truncated = true;
    const s = await run();
    expect(s.summary).toContain("LIST_TRUNCATED");
    expect(s.ok).toBe(false);
    expect(pings).toBe(0);
  });

  it("more markers than one round can leave is red and sends no ping", async () => {
    for (let i = 0; i < 11; i++) put(`run${String(i).padStart(12, "0")}`, S0 + 600);
    const s = await run();
    expect(s.summary).toContain("LIST_TRUNCATED");
    expect(pings).toBe(0);
  });

  it.each(["canary", "list", "marker"] as const)("with no good read ever, a failed %s read is red at once and sends no ping", async (which) => {
    put(RUN, S0 + 600);
    fail[which] = 403;
    const s = await run();
    expect(s.ok).toBe(false);
    expect(s.summary).toContain("could not measure");
    expect(s.summary).toContain("403");
    expect(alerts).toHaveLength(1);
    expect(pings).toBe(0);
  });

  it("after a good read, failures 1 and 2 hold the verdict with no ping, and 3 is red", async () => {
    await run(0);
    fail.list = 500;
    expect(await run(10)).toMatchObject({ ok: true, fails: 1 });
    expect(await run(20)).toMatchObject({ ok: true, fails: 2 });
    expect((await run(30)).ok).toBe(false);
    expect(pings).toBe(1);
    expect(alerts).toHaveLength(1);
    fail = {};
    expect(await run(40)).toMatchObject({ ok: true, fails: 0 });
  });

  it("a thrown fetch error that carries the URL reaches no log, alert or state", async () => {
    fail.throwAll = true;
    await run();
    const all = logs.join() + alerts.join() + [...store.m.values()].join();
    expect(all).not.toContain("a".repeat(32));
    expect(all).not.toContain("r2.cloudflarestorage.com/pf");
    expect(all).not.toContain(SECRET);
  });

  it.each([
    "CONFORMANCE_OPEN_R2_ENDPOINT", "CONFORMANCE_OPEN_R2_ACCESS_KEY_ID", "CONFORMANCE_OPEN_R2_SECRET_ACCESS_KEY", "CONFORMANCE_OPEN_PING_URL",
  ])("without %s it is red, names it, and makes no request", async (name) => {
    const s = await run(0, env({ [name]: undefined }));
    expect(s.ok).toBe(false);
    expect(s.summary).toContain("could not measure");
    expect(s.summary).toContain(name);
    expect(requests).toEqual([]);
    expect(pings).toBe(0);
  });

  it("an endpoint that is not an R2 account host is refused with no request", async () => {
    const s = await run(0, env({ CONFORMANCE_OPEN_R2_ENDPOINT: `${ENDPOINT}.example.invalid` }));
    expect(s.summary).toContain("CONFORMANCE_OPEN_R2_ENDPOINT");
    expect(requests).toEqual([]);
  });

  it("an alert that is not delivered is sent again and withholds the cron ping", async () => {
    put(RUN, S0 - 7200);
    alertStatus = 500;
    await run(0);
    expect(cronPings).toBe(0);
    alertStatus = 200;
    await run(10);
    expect(alerts).toHaveLength(2);
  });
});

describe("the state store", () => {
  it("a run that cannot record its state is red, also while failed reads hold a green verdict", async () => {
    await run(0);
    store.put = async (k: string, v: string) => { if (k === "conformance-round") throw new Error("kv"); store.m.set(k, v); };
    fail.list = 500;
    const posture = () => (JSON.parse(store.m.get("last-run")!) as { posture: number }).posture;
    const before = posture();
    for (const minute of [10, 20, 30, 40]) {
      await run(minute);
      expect(posture()).toBe(before + 1);
    }
    const r = await worker.fetch(new Request("https://m.example.invalid/run?key=t"),
      env({ MONITOR_HOST: "m.example.invalid", RUN_KEY: "t" }));
    expect(await r.text()).toContain("could not record");
  });

  it("a held verdict shows no marker count, so an old one is not read as current", async () => {
    put(RUN, S0 + 600);
    expect((await run(0)).open).toBe(1);
    fail.list = 500;
    expect(await run(10)).toMatchObject({ ok: true, fails: 1, open: null });
  });

  it.each(["not json", "null"])("/health with a state of %j answers watch not ok, not a crash", async (bad) => {
    await run(0);
    store.m.set("conformance-round", bad);
    const r = await worker.fetch(new Request("https://m.example.invalid/health"), env({ MONITOR_HOST: "m.example.invalid" }));
    expect([200, 503]).toContain(r.status);
    expect((await r.json() as { watch: unknown }).watch).toEqual({ ok: false });
  });
});

describe("MUST 7: a marker is untrusted data", () => {
  const E = S0 + 600;
  it.each([
    ["a run id with markup", `{"deadline":${E},"run_id":"<a href=x>y</a>"}`],
    ["a run id that is a URL", `{"deadline":${E},"run_id":"https://evil.example"}`],
    ["a run id of another marker", marker("runffffffffffff", E)],
    ["a deadline as text", `{"deadline":"${E}","run_id":"${RUN}"}`],
    ["a float deadline", `{"deadline":${E}.0,"run_id":"${RUN}"}`],
    ["a negative deadline", `{"deadline":-${E},"run_id":"${RUN}"}`],
    ["a deadline of 13 digits", `{"deadline":${E}000,"run_id":"${RUN}"}`],
    ["an extra key", `{"deadline":${E},"run_id":"${RUN}","note":"evil.example"}`],
    ["a body of 1 MB", "evil".repeat(262_144)],
  ])("%s is could-not-measure at once, and no byte of it is copied", async (_name, body) => {
    await run(0);
    bucket.set(`run/open/${RUN}`, { body, uploaded: S0 });
    const s = await run(10);
    expect(s.ok).toBe(false);
    expect(s.summary).toContain("could not measure");
    expect(s.summary).toContain(`MARKER_BODY_BAD ${RUN}`);
    expect(pings).toBe(1);
    expect(alerts.join() + s.summary).not.toMatch(/evil|href/);
  });

  it("a body larger than the list said is not read past the cap", async () => {
    let chunks = 0;
    const stream = new ReadableStream({ pull(c) { if (++chunks > 1000) c.close(); else c.enqueue(new Uint8Array(100)); } });
    bucket.set(`run/open/${RUN}`, { body: "", uploaded: S0, size: 60, stream });
    expect((await run()).summary).toContain(`MARKER_BODY_BAD ${RUN}`);
    expect(chunks).toBeLessThan(10);
  });

  it("a key that is not a run id is could-not-measure and is not copied; the other marker is still judged", async () => {
    bucket.set("run/open/<evil.example>", { body: "x", uploaded: S0 });
    put(RUN, S0 - 7200);
    const s = await run();
    expect(s.summary).toContain("MARKER_KEY_BAD");
    expect(s.summary).toContain("past its deadline");
    expect(alerts.join()).not.toContain("evil");
    expect(pings).toBe(0);
  });
});

describe("what the public sees", () => {
  it("/health carries a count and a verdict: no run id, no name of the round, red when overdue", async () => {
    put(RUN, S0 - 7200);
    await run();
    const r = await worker.fetch(new Request("https://m.example.invalid/health"), env({ MONITOR_HOST: "m.example.invalid" }));
    const text = await r.text();
    expect(r.status).toBe(503);
    expect(JSON.parse(text).watch).toEqual({ ok: false, count: 1, failedReads: 0, ageSec: 0 });
    expect(text).not.toContain(RUN);
    expect(text).not.toMatch(/conformance|round|marker|r2/i);
  });
});

it("a red round counts as a posture failure of the run, so /health goes red", async () => {
  const posture = () => (JSON.parse(store.m.get("last-run")!) as { posture: number }).posture;
  await run(0);
  const green = posture();
  put(RUN, S0 - 7200);
  await run(10);
  expect(posture()).toBe(green + 1);
});

describe("MUST 5: one read credential, and nothing to act with", () => {
  const file = (...p: string[]) => readFileSync(join(__dirname, "..", ...p), "utf8");
  const names = ["R2_ENDPOINT", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY", "PING_URL"].map((n) => `CONFORMANCE_OPEN_${n}`);

  it("wrangler.toml binds no R2 bucket and switches the check on", () => {
    expect(file("wrangler.toml")).not.toMatch(/^\s*\[+\s*r2_buckets|^\s*r2_buckets\s*=/m);
    expect(file("wrangler.toml")).toMatch(/^CONFORMANCE_ROUND_CHECK = "on"$/m);
  });

  it("deploy.yml puts this closed set of Worker secrets and no other", () => {
    const wf = file(".github", "workflows", "deploy.yml");
    const listed = [...wf.matchAll(/^\s*names="([^"]+)"$/gm)].flatMap((m) => m[1].split(" "));
    const single = [...wf.matchAll(/wrangler secret put (\w+)$/gm)].map((m) => m[1]);
    const azure = ["TENANT_ID", "CLIENT_ID", "CLIENT_SECRET", "SUBSCRIPTION_ID", "RESOURCE_GROUP", "PING_URL"].map((n) => `AZURE_AGE_${n}`);
    expect([...listed, ...single].sort()).toEqual(["GH_ACTIONS_READ_TOKEN", "GH_SCHEDULE_REPO", ...azure, ...names].sort());
  });

  it("deploy.yml sets the four secrets on the tag path, from env, on stdin, after checking all of them", () => {
    const wf = file(".github", "workflows", "deploy.yml");
    const from = wf.indexOf("- name: Set the round check secrets on the Worker");
    const s = wf.slice(from, wf.indexOf("- name: ", from + 10));
    expect(s).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    for (const n of names) expect(s).toContain(`${n}: \${{ secrets.${n} }}`);
    const script = s.slice(s.indexOf("run: |"));
    expect(script).not.toMatch(/\$\{\{\s*secrets\./);
    expect(script.indexOf(`[ -n "\${!n:-}" ]`)).toBeGreaterThan(0);
    expect(script.indexOf(`[ -n "\${!n:-}" ]`)).toBeLessThan(script.indexOf(`printf '%s' "\${!n}" | npx wrangler secret put "$n"`));
  });
});
