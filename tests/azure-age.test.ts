// AZURE.age (src/azure-age.ts, monitor#184): every test drives the real scheduled() handler against
// a fake Azure, a fake alert channel and a fake ping host.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";

const inventory = vi.hoisted(() => ({ errors: [] as string[] }));
vi.mock("../src/config", async (orig) => ({
  ...(await orig<typeof import("../src/config")>()),
  loadChecks: () => ({ checks: [], errors: inventory.errors }),
}));

const AGE_PING = "https://hc-ping.com/age-check";
const TG = "https://tg.example.invalid";
const ARM = "https://management.azure.com/";
const GROUP = "example-group";
const SUB = "33333333-3333-3333-3333-333333333333";
const T0 = Date.parse("2026-01-02T00:00:00Z");
const MIN = 60_000;

const ago = (minutes: number) => new Date(T0 - minutes * MIN).toISOString().replace("Z", "4567Z");
const res = (type: string, name: string, createdTime?: string) => ({ type, name, createdTime });
const VM = "Microsoft.Compute/virtualMachines";

function kv() {
  const m = new Map<string, string>();
  return {
    m,
    get: async (k: string) => m.get(k) ?? null,
    put: async (k: string, v: string) => { m.set(k, v); },
    delete: async (k: string) => { m.delete(k); },
  };
}

interface Azure {
  pages: unknown[];
  loginStatus: number;
  listStatus: number;
  ageStatus: number;
  requests: { url: string; init?: RequestInit }[];
  alerts: string[];
  pings: number;
}
let az: Azure;
let store: ReturnType<typeof kv>;
let logs: string[];

function env(over: Record<string, string | undefined> = {}): Env {
  return {
    TELEGRAM_API_BASE: TG,
    GATUS_TELEGRAM_BOT_TOKEN: "111:AAtest",
    GATUS_TELEGRAM_CHAT_ID: "12345",
    HC_CRON_PING_URL: "https://hc-ping.com/cron",
    MONITOR_STATE: store,
    AZURE_AGE_TENANT_ID: "11111111-1111-1111-1111-111111111111",
    AZURE_AGE_CLIENT_ID: "22222222-2222-2222-2222-222222222222",
    AZURE_AGE_CLIENT_SECRET: "client-secret-value",
    AZURE_AGE_SUBSCRIPTION_ID: SUB,
    AZURE_AGE_RESOURCE_GROUP: GROUP,
    AZURE_AGE_PING_URL: AGE_PING,
    ...over,
  } as unknown as Env;
}

let cronPings: number;
async function run(minute = 0, e: Env = env()) {
  vi.setSystemTime(T0 + minute * MIN);
  const pending: Promise<unknown>[] = [];
  await worker.scheduled({} as ScheduledEvent, e, { waitUntil: (p: Promise<unknown>) => { pending.push(p); } } as unknown as ExecutionContext);
  await Promise.all(pending);
  const raw = store.m.get("azure-resource-age");
  return raw ? JSON.parse(raw) as { ok: boolean; summary: string; fails: number } : null;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  inventory.errors = [];
  store = kv();
  logs = [];
  cronPings = 0;
  az = { pages: [{ value: [] }], loginStatus: 200, listStatus: 200, ageStatus: 200, requests: [], alerts: [], pings: 0 };
  vi.stubGlobal("console", { ...console, log: (...a: unknown[]) => logs.push(JSON.stringify(a)) });
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (u === AGE_PING) { az.pings++; return new Response("ok"); }
    if (u.startsWith("https://hc-ping.com/")) { cronPings++; return new Response("ok"); }
    if (new URL(u).origin === TG) {
      const text = init?.body ? (JSON.parse(String(init.body)) as { text: string }).text : "";
      if (!text.includes("AZURE.age")) return new Response("{}");
      az.alerts.push(text);
      return new Response("{}", { status: az.ageStatus });
    }
    az.requests.push({ url: u, init });
    if (u.startsWith("https://login.microsoftonline.com/")) {
      return Response.json({ access_token: "bearer-value" }, { status: az.loginStatus });
    }
    if (u.startsWith(ARM)) {
      const page = Number(new URL(u).searchParams.get("page") ?? "0");
      return Response.json(az.pages[page] ?? {}, { status: az.listStatus });
    }
    return new Response("ok"); // the two other sweeps
  });
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("AZURE.age: what is red", () => {
  it("fresh short-lived and old permanent resources are green, and ping", async () => {
    az.pages = [{ value: [
      res(VM, "vm-new", ago(119)),
      res("Microsoft.Network/virtualNetworks", "net", ago(100_000)),
      res("Microsoft.Compute/galleries/images/versions", "img", ago(100_000)),
    ] }];
    const s = await run();
    expect(s!.ok).toBe(true);
    expect(az.alerts).toEqual([]);
    expect(az.pings).toBe(1);
  });

  it.each([
    VM, "Microsoft.Compute/virtualMachines/extensions", "Microsoft.Compute/disks",
    "Microsoft.Network/networkInterfaces", "Microsoft.Network/publicIPAddresses",
  ])("an old %s is red, pages, and still pings", async (type) => {
    az.pages = [{ value: [res(type, "left-over", ago(121))] }];
    const s = await run();
    expect(s!.ok).toBe(false);
    expect(s!.summary).toContain("left-over is 121 minutes old");
    expect(az.alerts).toHaveLength(1);
    expect(az.alerts[0]).toContain("left-over");
    expect(az.pings).toBe(1);
  });

  it("the limit is a var", async () => {
    az.pages = [{ value: [res(VM, "vm", ago(10))] }];
    expect((await run(0, env({ AZURE_AGE_MAX_MINUTES: "5" })))!.ok).toBe(false);
  });

  it("an unexpected type is red at any age, dated or not", async () => {
    az.pages = [{ value: [res("Microsoft.Storage/storageAccounts", "odd", ago(1))] }];
    const s = await run();
    expect(s!.ok).toBe(false);
    expect(s!.summary).toContain("unexpected resource type");
    expect(az.pings).toBe(1);
  });

  it.each([
    ["no creation time", undefined],
    ["a time that does not parse", "yesterday"],
    ["a time with no zone", "2026-01-01T23:59:00"],
  ])("a short-lived resource with %s is red and does NOT ping: it was not checked", async (_n, created) => {
    az.pages = [{ value: [res(VM, "undated", created)] }];
    const s = await run();
    expect(s!.ok).toBe(false);
    expect(az.alerts).toHaveLength(1);
    expect(az.pings).toBe(0);
  });
});

describe("AZURE.age: the read", () => {
  it("asks for creation times, reads with GET only, and follows no redirect", async () => {
    await run();
    const list = az.requests.find((r) => r.url.startsWith(ARM))!;
    expect(list.url).toContain(`subscriptions/${SUB}/resourceGroups/${GROUP}/resources?api-version=2021-04-01&$expand=createdTime`);
    expect(list.init?.method).toBe("GET");
    for (const r of az.requests) expect(r.init?.redirect).toBe("manual");
  });

  it("follows nextLink: an old resource on the second page is red", async () => {
    az.pages = [{ value: [], nextLink: `${ARM}next?page=1` }, { value: [res(VM, "page-two", ago(500))] }];
    const s = await run();
    expect(s!.summary).toContain("page-two");
    expect(az.pings).toBe(1);
  });

  it("never sends the token to a nextLink on another host", async () => {
    az.pages = [{ value: [], nextLink: "https://management.azure.com.example.invalid/x" }];
    const s = await run();
    expect(az.requests.some((r) => r.url.includes("example.invalid/x"))).toBe(false);
    expect(s!.ok).toBe(false);
    expect(az.pings).toBe(0);
  });

  it("stops at 50 pages and counts that as a failed read", async () => {
    az.pages = [{ value: [], nextLink: `${ARM}next?page=0` }];
    const s = await run();
    expect(az.requests.filter((r) => r.url.startsWith(ARM))).toHaveLength(50);
    expect(s!.summary).toContain("more than 50 pages");
    expect(az.pings).toBe(0);
  });

  it.each([
    ["no list", { error: "x" }, "response carried no list"],
    ["an entry with no type", { value: [{ name: "n" }] }, "entry with no type or name"],
    ["an entry with no name", { value: [{ type: "Microsoft.Network/virtualNetworks" }] }, "entry with no type or name"],
    ["a nextLink that is not text", { value: [], nextLink: 7 }, "bad next page link"],
  ])("a response with %s is a failed read, not an empty group", async (_n, page, why) => {
    az.pages = [page];
    const s = await run();
    expect(s!.ok).toBe(false);
    expect(s!.fails).toBe(1);
    expect(s!.summary).toContain(why);
    expect(az.pings).toBe(0);
  });
});

describe("AZURE.age: unreadable group", () => {
  it("after a good read, failures 1 and 2 hold the green verdict and 3 is red; none of them ping", async () => {
    await run(0);
    az.listStatus = 500;
    const one = await run(5);
    const two = await run(10);
    expect([one!.ok, two!.ok]).toEqual([true, true]);
    expect(az.alerts).toEqual([]);
    const three = await run(15);
    expect(three!.ok).toBe(false);
    expect(three!.summary).toContain("3 failure(s) in a row");
    expect(three!.summary).toContain("HTTP 500");
    expect(az.alerts).toHaveLength(1);
    expect(az.pings).toBe(1); // the good read only
  });

  it("a good read resets the count", async () => {
    await run(0);
    az.listStatus = 500; await run(5); await run(10);
    az.listStatus = 200; await run(15);
    az.listStatus = 500;
    const s = await run(20);
    expect(s!.ok).toBe(true);
    expect(s!.fails).toBe(1);
  });

  it("a failed read does not turn a red verdict green", async () => {
    az.pages = [{ value: [res(VM, "stuck", ago(500))] }];
    await run(0);
    az.listStatus = 500;
    const s = await run(5);
    expect(s!.ok).toBe(false);
    expect(s!.summary).toContain("stuck");
  });

  it("with no good read ever, the first failure is red (UNKNOWN is not green)", async () => {
    az.loginStatus = 401;
    const s = await run();
    expect(s!.ok).toBe(false);
    expect(s!.summary).toContain("login: HTTP 401");
    expect(az.alerts).toHaveLength(1);
    expect(az.pings).toBe(0);
  });

  it("a thrown fetch error that carries the URL reaches no log, alert or state", async () => {
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (new URL(u).origin === TG) { az.alerts.push(String(init?.body)); return new Response("{}"); }
      if (u.startsWith("https://login.")) return Response.json({ access_token: "bearer-value" });
      if (u.startsWith(ARM)) throw new TypeError(`connect failed ${u}`);
      return new Response("ok");
    });
    await run();
    const everything = [...az.alerts, ...logs, store.m.get("azure-resource-age"), store.m.get("last-run")].join(" ");
    for (const secret of [GROUP, SUB, "client-secret-value", "bearer-value"]) expect(everything).not.toContain(secret);
    expect(everything).toContain("TypeError");
  });
});

describe("AZURE.age: configuration", () => {
  it.each([
    "AZURE_AGE_TENANT_ID", "AZURE_AGE_CLIENT_ID", "AZURE_AGE_CLIENT_SECRET",
    "AZURE_AGE_SUBSCRIPTION_ID", "AZURE_AGE_RESOURCE_GROUP", "AZURE_AGE_PING_URL",
  ])("without %s the state is UNKNOWN and red, with no request and no ping", async (name) => {
    const s = await run(0, env({ [name]: undefined }));
    expect(s!.ok).toBe(false);
    expect(s!.summary).toContain("UNKNOWN");
    expect(s!.summary).toContain(name);
    expect(az.requests.filter((r) => /login\.|management\./.test(r.url))).toEqual([]);
    expect(az.alerts).toHaveLength(1);
    expect(az.pings).toBe(0);
  });

  it("a ping URL on a host that only starts like the ping host is refused", async () => {
    const s = await run(0, env({ AZURE_AGE_PING_URL: "https://hc-ping.com.example.invalid/x" }));
    expect(s!.summary).toContain("AZURE_AGE_PING_URL");
    expect(az.requests.filter((r) => r.url.includes("example.invalid"))).toEqual([]);
  });

  it("a group name that would change the request path is refused", async () => {
    const s = await run(0, env({ AZURE_AGE_RESOURCE_GROUP: "a/../b" }));
    expect(s!.summary).toContain("AZURE_AGE_RESOURCE_GROUP");
    expect(az.requests.filter((r) => /login\.|management\./.test(r.url))).toEqual([]);
  });

  it("off switches it off; any other value does not", async () => {
    expect(await run(0, env({ AZURE_AGE_CHECK: "off" }))).toBeNull();
    expect(az.pings).toBe(0);
    expect(await run(5, env({ AZURE_AGE_CHECK: "Off?" }))).not.toBeNull();
  });
});

describe("AZURE.age: independence and cadence", () => {
  it("runs, pages and pings when the probe inventory is invalid and the run stops early", async () => {
    inventory.errors = ["test: inventory invalid"];
    az.pages = [{ value: [res(VM, "stuck", ago(500))] }];
    await run();
    expect(az.alerts).toHaveLength(1);
    expect(az.pings).toBe(1);
  });

  it("runs when a later part of the run throws", async () => {
    store.m.set("workersdev-coverage", "not json");
    await expect(run()).rejects.toThrow();
    expect(az.pings).toBe(1);
  });

  it("sweeps every cron run by default and is never more than 15 minutes apart", async () => {
    await run(0); await run(4.9);
    expect(az.pings).toBe(2);
    const slow = env({ AZURE_AGE_SWEEP_INTERVAL_MIN: "240" });
    await run(9.9, slow); // 5 minutes later: not due
    expect(az.pings).toBe(2);
    await run(14.9, slow); // 10 minutes later: due, whatever the var says
    expect(az.pings).toBe(3);
  });

  it("a standing red pages once, again when it changes, and again after an hour", async () => {
    az.pages = [{ value: [res(VM, "one", ago(500))] }];
    await run(0); await run(5); await run(55);
    expect(az.alerts).toHaveLength(1);
    await run(60);
    expect(az.alerts).toHaveLength(2);
    az.pages = [{ value: [res(VM, "one", ago(500)), res(VM, "two", ago(500))] }];
    await run(65);
    expect(az.alerts).toHaveLength(3);
  });

  it("a page that was not delivered is sent again, and withholds the cron ping", async () => {
    az.pages = [{ value: [res(VM, "stuck", ago(500))] }];
    az.ageStatus = 500; // only THIS page fails: the others in the same run are delivered
    await run(0);
    expect(cronPings).toBe(0);
    expect(az.pings).toBe(1); // the check itself works
    az.ageStatus = 200;
    await run(5);
    expect(az.alerts).toHaveLength(2);
  });
});

describe("AZURE.age: what the public sees, and the deploy", () => {
  it("/health carries the verdict and no resource name", async () => {
    az.pages = [{ value: [res(VM, "private-name", ago(500))] }];
    await run();
    const r = await worker.fetch(new Request("https://m.example.invalid/health"), env({ MONITOR_HOST: "m.example.invalid" }));
    const text = await r.text();
    expect(r.status).toBe(503);
    expect(JSON.parse(text).resourceAge).toEqual({ ok: false, failedReads: 0, ageSec: 0 });
    expect(text).not.toContain("private-name");
    expect(text).not.toContain(GROUP);
  });

  it("wrangler.toml switches the check on", () => {
    expect(readFileSync(join(__dirname, "..", "wrangler.toml"), "utf8")).toMatch(/^AZURE_AGE_CHECK = "on"$/m);
  });

  it("deploy.yml sets all six secrets on the tag path, on stdin, after checking all of them", () => {
    const wf = readFileSync(join(__dirname, "..", ".github", "workflows", "deploy.yml"), "utf8");
    const s = wf.slice(wf.indexOf("- name: Set the resource age secrets on the Worker"));
    expect(s).toContain("if: startsWith(github.ref, 'refs/tags/v')");
    const names = ["TENANT_ID", "CLIENT_ID", "CLIENT_SECRET", "SUBSCRIPTION_ID", "RESOURCE_GROUP", "PING_URL"].map((n) => `AZURE_AGE_${n}`);
    for (const n of names) expect(s).toContain(`${n}: \${{ secrets.${n} }}`);
    expect(s).toContain(`names="${names.join(" ")}"`);
    const script = s.slice(s.indexOf("run: |"));
    expect(script).not.toMatch(/\$\{\{\s*secrets\./);
    expect(script.indexOf(`[ -n "\${!n:-}" ]`)).toBeGreaterThan(0);
    expect(script.indexOf(`[ -n "\${!n:-}" ]`)).toBeLessThan(script.indexOf(`printf '%s' "\${!n}" | npx wrangler secret put "$n"`));
  });
});
