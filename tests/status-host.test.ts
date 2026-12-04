// monitor#133 review item 1: the status hostname serves the page and nothing else. /health,
// the gated /run and any later route must not answer on a second public hostname.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import worker, { isStatusHost } from "../src/index";
import type { Env } from "../src/env";

const kv = { get: async () => null, put: async () => undefined } as unknown as KVNamespace;
const env = { MONITOR_STATE: kv, RUN_KEY: "k", STATUS_HOST: "status.example.test" } as unknown as Env;
const call = (url: string, method = "GET") => worker.fetch(new Request(url, { method }), env);

describe("status host routing", () => {
  it("serves / and /api/status.json on the status host", async () => {
    const page = await call("https://status.example.test/");
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const json = await call("https://status.example.test/api/status.json");
    expect(json.status).toBe(200);
    expect((await json.json() as { overall: string }).overall).toBe("unknown");
  });

  it("answers 404 to /run on the status host, even with the right key", async () => {
    const r = await call("https://status.example.test/run?key=k");
    expect(r.status).toBe(404);
  });

  it("answers 404 to /health and any other path on the status host", async () => {
    expect((await call("https://status.example.test/health")).status).toBe(404);
    expect((await call("https://status.example.test/internal/deadman-hc-ping", "POST")).status).toBe(404);
    expect((await call("https://status.example.test/anything")).status).toBe(404);
  });

  it("refuses a write method on the page", async () => {
    expect((await call("https://status.example.test/", "POST")).status).toBe(405);
  });

  // CONTROL: the limit is by host, so the monitor host keeps its routes.
  it("still serves /health on the monitor host", async () => {
    const r = await call("https://monitor.example.test/health");
    expect(r.status).toBe(503); // no run recorded in the empty KV
    expect((await r.json() as { reason: string }).reason).toBe("no run recorded yet");
  });

  it("matches the host case-insensitively and limits nothing when unset", () => {
    expect(isStatusHost("STATUS.example.test", env)).toBe(true);
    expect(isStatusHost("status.example.test", { ...env, STATUS_HOST: undefined } as Env)).toBe(false);
  });
});

// The limit fails OPEN if STATUS_HOST is unset, so CI holds it set and tied to a real route.
describe("wrangler.toml STATUS_HOST", () => {
  const toml = readFileSync(new URL("../wrangler.toml", import.meta.url), "utf8");

  it("is set, and names a custom-domain route of this Worker", () => {
    const host = /^STATUS_HOST\s*=\s*"([^"]+)"/m.exec(toml)?.[1];
    expect(host, "STATUS_HOST var missing from wrangler.toml").toBeTruthy();
    const routes = [...toml.matchAll(/pattern\s*=\s*"([^"]+)",\s*custom_domain\s*=\s*true/g)].map((m) => m[1]);
    expect(routes).toContain(host);
  });
});
