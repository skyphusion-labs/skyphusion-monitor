// monitor#133: host routing FAILS CLOSED. The full route table answers only on the named
// monitor host; every other host gets the two public status paths and 404 elsewhere.
// ERNST-MON160 finding 1: the old rule limited only an exact status-host match, so a
// trailing-dot status host reached /health.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import worker, { isMonitorHost, normalizeHost } from "../src/index";
import type { Env } from "../src/env";

const kv = { get: async () => null, put: async () => undefined } as unknown as KVNamespace;
const env = { MONITOR_STATE: kv, RUN_KEY: "k", MONITOR_HOST: "monitor.example.test" } as unknown as Env;
const call = (url: string, method = "GET", e: Env = env) => worker.fetch(new Request(url, { method }), e);

describe("status-only hosts (every host but the monitor host)", () => {
  it("serves / and /api/status.json on the status host", async () => {
    const page = await call("https://status.example.test/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const json = await call("https://status.example.test/api/status.json");
    expect(json.status).toBe(200);
    expect((await json.json() as { overall: string }).overall).toBe("unknown");
  });

  it("answers 404 to /run on the status host, even with the right key", async () => {
    expect((await call("https://status.example.test/run?key=k")).status).toBe(404);
  });

  it("answers 404 to /health and any other path on the status host", async () => {
    expect((await call("https://status.example.test/health")).status).toBe(404);
    expect((await call("https://status.example.test/internal/deadman-hc-ping", "POST")).status).toBe(404);
    expect((await call("https://status.example.test/anything")).status).toBe(404);
  });

  // The ernst reproduction. Under the old rule this reached /health.
  it("limits a trailing-dot status host", async () => {
    expect((await call("https://status.example.test./health")).status).toBe(404);
    expect((await call("https://status.example.test./run?key=k")).status).toBe(404);
  });

  it("limits a host it has never heard of", async () => {
    expect((await call("https://surprise.example.test/health")).status).toBe(404);
  });

  it("refuses a write method on the page", async () => {
    expect((await call("https://status.example.test/", "POST")).status).toBe(405);
  });
});

describe("the monitor host", () => {
  it("still serves /health", async () => {
    const r = await call("https://monitor.example.test/health");
    expect(r.status).toBe(503); // no run recorded in the empty KV
    expect((await r.json() as { reason: string }).reason).toBe("no run recorded yet");
  });

  it("matches with a trailing dot and in upper case", async () => {
    expect((await call("https://MONITOR.example.test./health")).status).toBe(503);
  });

  it("serves the status page at / too", async () => {
    expect((await call("https://monitor.example.test/")).status).toBe(200);
  });
});

describe("fail closed", () => {
  // Unset or mistyped MONITOR_HOST must SHRINK the surface, never widen it.
  it("makes every host status-only when MONITOR_HOST is unset", async () => {
    const bare = { ...env, MONITOR_HOST: undefined } as unknown as Env;
    expect((await call("https://monitor.example.test/health", "GET", bare)).status).toBe(404);
    expect((await call("https://monitor.example.test/run?key=k", "GET", bare)).status).toBe(404);
    expect((await call("https://monitor.example.test/", "GET", bare)).status).toBe(200);
  });

  it("makes every host status-only when MONITOR_HOST is mistyped", async () => {
    const typo = { ...env, MONITOR_HOST: "monitr.example.test" } as unknown as Env;
    expect((await call("https://monitor.example.test/health", "GET", typo)).status).toBe(404);
  });

  it("normalizeHost lower-cases and strips trailing dots; isMonitorHost needs a value", () => {
    expect(normalizeHost(" Monitor.Example.Test.. ")).toBe("monitor.example.test");
    expect(isMonitorHost("monitor.example.test", { ...env, MONITOR_HOST: "" } as Env)).toBe(false);
  });
});

// Fail-closed makes an unset var safe, but it would also make /health unreachable. CI holds
// MONITOR_HOST set and equal to a live (uncommented) custom-domain route. ERNST-MON160 finding 2:
// the old regex also matched a commented-out route line.
describe("wrangler.toml MONITOR_HOST", () => {
  const live = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8")
    .split("\n").filter((l) => !l.trimStart().startsWith("#")).join("\n");

  it("is set, and names an uncommented custom-domain route of this Worker", () => {
    const host = /^MONITOR_HOST\s*=\s*"([^"]+)"/m.exec(live)?.[1];
    expect(host, "MONITOR_HOST var missing from wrangler.toml").toBeTruthy();
    const routes = [...live.matchAll(/pattern\s*=\s*"([^"]+)",\s*custom_domain\s*=\s*true/g)].map((m) => m[1]);
    expect(routes).toContain(host);
  });
});
