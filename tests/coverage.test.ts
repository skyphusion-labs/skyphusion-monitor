// fc#1194 A1 / fc#1180 F2 -- the workers.dev coverage assessor.
//
// DEFINITION OF DONE for this repo: a check does not count as fixed until it has
// been made to FAIL on purpose. Every rule below has a test that watches it
// report the BAD state, and the healthy case carries a control proving the pass
// is not vacuous (drop one allowance from the same census and it fails).
//
// What these tests deliberately do NOT prove: that the live account matches the
// census used here. Only the deployed sweep against the real API proves that.
// These prove the DECISION PATH, which is the half a stub can prove.
import { describe, expect, it } from "vitest";
import {
  assessWorkersDevCoverage,
  coverageSignature,
  prefixExposedWorkers,
  summarizeCoverage,
  validateWorkersDevPolicy,
  type SubdomainState,
  type WorkersDevPolicy,
} from "../src/coverage";
import { loadChecks, loadWorkersDevPolicy } from "../src/config";

/** The live census shape at 2026-08-01: 56 Workers, 3 with workers.dev + previews on. */
const LIVE_ENABLED = ["sidvicious-search", "slate-logs", "slate-search"];
function liveCensus(): SubdomainState[] {
  const off: SubdomainState[] = Array.from({ length: 53 }, (_, i) => ({
    script: `worker-off-${String(i).padStart(2, "0")}`,
    enabled: false,
    previewsEnabled: false,
  }));
  const on: SubdomainState[] = LIVE_ENABLED.map((script) => ({ script, enabled: true, previewsEnabled: true }));
  return [...off, ...on];
}
function livePolicy(): WorkersDevPolicy {
  return { allowed: LIVE_ENABLED.map((script) => ({ script, reason: `test reason ${script}`, coverage: "monitor#44" })) };
}

describe("assessWorkersDevCoverage -- healthy case + its control", () => {
  it("PASSES on the live census when every enabled Worker is declared", () => {
    expect(assessWorkersDevCoverage(liveCensus(), livePolicy())).toEqual([]);
  });

  it("CONTROL: the same census FAILS when one allowance is dropped (the pass is not vacuous)", () => {
    const policy = { allowed: livePolicy().allowed.filter((a) => a.script !== "slate-search") };
    const findings = assessWorkersDevCoverage(liveCensus(), policy);
    // slate-search loses its allowance -> both its workers.dev and its preview URLs are undeclared.
    expect(findings.map((f) => f.code).sort()).toEqual(["preview-urls-undeclared", "workers-dev-undeclared"]);
    expect(new Set(findings.map((f) => f.script))).toEqual(new Set(["slate-search"]));
  });
});

describe("assessWorkersDevCoverage -- made to fail on purpose", () => {
  it("FAILS on a Worker that appears tomorrow with workers.dev on and no allowance", () => {
    // The whole point of deriving the list from the API: nobody has to remember this Worker.
    const census = [...liveCensus(), { script: "brand-new-worker", enabled: true, previewsEnabled: false }];
    const findings = assessWorkersDevCoverage(census, livePolicy());
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe("workers-dev-undeclared");
    expect(findings[0].script).toBe("brand-new-worker");
  });

  it("FAILS on preview URLs enabled without an allowance (the second bypass hostname)", () => {
    const census = [...liveCensus(), { script: "preview-only", enabled: false, previewsEnabled: true }];
    const findings = assessWorkersDevCoverage(census, livePolicy());
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe("preview-urls-undeclared");
  });

  it("FAILS on UNKNOWN preview state rather than reading it as off", () => {
    const census = [...liveCensus(), { script: "unknowable", enabled: false, previewsEnabled: null }];
    const findings = assessWorkersDevCoverage(census, livePolicy());
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe("preview-state-unknown");
  });

  it("FAILS on a STALE allowance, so the list cannot rot into a permanent silent pass", () => {
    // slate-logs got turned off; the allowance outlived it.
    const census = liveCensus().map((s) => (s.script === "slate-logs" ? { ...s, enabled: false, previewsEnabled: false } : s));
    const findings = assessWorkersDevCoverage(census, livePolicy());
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe("allowance-stale");
    expect(findings[0].script).toBe("slate-logs");
  });

  it("FAILS on an allowance naming a Worker that does not exist", () => {
    const policy = { allowed: [...livePolicy().allowed, { script: "deleted-worker", reason: "r", coverage: "c" }] };
    const findings = assessWorkersDevCoverage(liveCensus(), policy);
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe("allowance-without-script");
  });

  it("FAILS on a zero-length enumeration (empty success != empty account, fc#1180 F5)", () => {
    const findings = assessWorkersDevCoverage([], livePolicy());
    expect(findings).toHaveLength(1);
    expect(findings[0].code).toBe("enumeration-empty");
  });

  it("reports EVERY undeclared Worker, not just the first", () => {
    const census = [
      ...liveCensus(),
      { script: "new-a", enabled: true, previewsEnabled: false },
      { script: "new-b", enabled: true, previewsEnabled: false },
    ];
    const findings = assessWorkersDevCoverage(census, livePolicy());
    expect(findings.map((f) => f.script)).toEqual(["new-a", "new-b"]);
  });

  it("orders findings deterministically so the alert signature is stable", () => {
    const census = [
      ...liveCensus(),
      { script: "zzz", enabled: true, previewsEnabled: false },
      { script: "aaa", enabled: true, previewsEnabled: false },
    ];
    const a = coverageSignature(assessWorkersDevCoverage(census, livePolicy()));
    const b = coverageSignature(assessWorkersDevCoverage([...census].reverse(), livePolicy()));
    expect(a).toBe(b);
    expect(a).toBe("aaa:workers-dev-undeclared,zzz:workers-dev-undeclared");
  });

  it("summarizes findings without swallowing the count", () => {
    const census = liveCensus().concat(
      Array.from({ length: 10 }, (_, i) => ({ script: `extra-${i}`, enabled: true, previewsEnabled: false })),
    );
    const s = summarizeCoverage(assessWorkersDevCoverage(census, livePolicy()), census.length);
    expect(s).toContain("10 finding(s)");
    expect(s).toContain("+2 more");
  });
});

describe("assessWorkersDevCoverage -- prefix allowances (WordPress estate churn)", () => {
  const wp = { prefix: "wp-", reason: "fc#2079", coverage: "none" };
  it("PASSES a NEW wp-* Worker with workers.dev and previews on, no exact entry", () => {
    const census = [...liveCensus(), { script: "wp-sprint1214", enabled: true, previewsEnabled: true }];
    expect(assessWorkersDevCoverage(census, { ...livePolicy(), allowedPrefixes: [wp] })).toEqual([]);
  });
  it("CONTROL: the same Worker FAILS without the prefix", () => {
    const census = [...liveCensus(), { script: "wp-sprint1214", enabled: true, previewsEnabled: true }];
    expect(assessWorkersDevCoverage(census, livePolicy()).map((f) => f.code)).toEqual([
      "preview-urls-undeclared", "workers-dev-undeclared",
    ]);
  });
  it("a prefix does NOT cover a name that only contains it", () => {
    const census = [...liveCensus(), { script: "x-wp-thing", enabled: true, previewsEnabled: false }];
    expect(assessWorkersDevCoverage(census, { ...livePolicy(), allowedPrefixes: [wp] })[0].code).toBe("workers-dev-undeclared");
  });
  it("a prefix with zero matching Workers is not a finding (a deleted dev Worker does not page)", () => {
    expect(assessWorkersDevCoverage(liveCensus(), { ...livePolicy(), allowedPrefixes: [wp] })).toEqual([]);
  });
  it("still FAILS an unknown preview state under a prefix", () => {
    const census = [...liveCensus(), { script: "wp-x", enabled: true, previewsEnabled: null }];
    expect(assessWorkersDevCoverage(census, { ...livePolicy(), allowedPrefixes: [wp] })[0].code).toBe("preview-state-unknown");
  });
});

describe("validateWorkersDevPolicy -- prefix allowances", () => {
  it("rejects a prefix that could widen to the whole account", () => {
    for (const prefix of ["", "-", "w-", "wp", "WP-", "wp-*"]) {
      expect(validateWorkersDevPolicy({ allowed: [], allowedPrefixes: [{ prefix, reason: "r", coverage: "c" }] })).toHaveLength(1);
    }
  });
  it("requires reason and coverage, rejects duplicates and non-arrays", () => {
    expect(validateWorkersDevPolicy({ allowed: [], allowedPrefixes: [{ prefix: "wp-" }] })).toHaveLength(2);
    expect(validateWorkersDevPolicy({ allowed: [], allowedPrefixes: [
      { prefix: "wp-", reason: "r", coverage: "c" }, { prefix: "wp-", reason: "r", coverage: "c" },
    ] })).toEqual(["workersDev.allowedPrefixes[1] (wp-): duplicate prefix"]);
    expect(validateWorkersDevPolicy({ allowed: [], allowedPrefixes: "wp-" })).toEqual(["workersDev.allowedPrefixes is not an array"]);
  });
  it("rejects an exact entry that a prefix already covers", () => {
    expect(validateWorkersDevPolicy({
      allowed: [{ script: "wp-dispatch", reason: "r", coverage: "c" }],
      allowedPrefixes: [{ prefix: "wp-", reason: "r", coverage: "c" }],
    })).toEqual(["workersDev.allowed (wp-dispatch): already covered by an allowedPrefixes entry; remove the exact entry"]);
  });
  it("rejects a prefix inside another prefix", () => {
    expect(validateWorkersDevPolicy({ allowed: [], allowedPrefixes: [
      { prefix: "wp-", reason: "r", coverage: "c" }, { prefix: "wp-x-", reason: "r", coverage: "c" },
    ] })).toEqual(["workersDev.allowedPrefixes (wp-x-): already covered by prefix wp-; remove it"]);
  });
  it("names prefix-allowed exposures in the summary (silent, not invisible)", () => {
    const census = [...liveCensus(),
      { script: "wp-b", enabled: true, previewsEnabled: false },
      { script: "wp-a", enabled: false, previewsEnabled: true },
      { script: "wp-off", enabled: false, previewsEnabled: false }];
    const policy = { ...livePolicy(), allowedPrefixes: [{ prefix: "wp-", reason: "r", coverage: "c" }] };
    const exposed = prefixExposedWorkers(census, policy);
    expect(exposed).toEqual(["wp-a", "wp-b"]);
    expect(summarizeCoverage(assessWorkersDevCoverage(census, policy), census.length, exposed)).toContain("prefix-allowed exposed: wp-a, wp-b");
  });
  it("the shipped policy carries the wp- prefix", () => {
    expect(loadWorkersDevPolicy().policy.allowedPrefixes?.map((p) => p.prefix)).toEqual(["wp-"]);
  });
});

describe("validateWorkersDevPolicy -- an unusable policy must fail closed", () => {
  it("accepts the shipped policy", () => {
    const { policy, errors } = loadWorkersDevPolicy();
    expect(errors).toEqual([]);
    expect(policy.allowed.length).toBeGreaterThan(0);
  });

  it("records the consumed workers.dev doors (#87; mt5-risk-agent retired fc#2620)", () => {
    const { policy, errors } = loadWorkersDevPolicy();
    expect(errors).toEqual([]);
    expect(policy.allowed.map((a) => a.script)).toEqual(expect.arrayContaining([
      "slate-logs",
      "slate-search",
      "sidvicious-search",
    ]));
  });

  it("requires a reason AND a coverage pointer on every allowance", () => {
    expect(validateWorkersDevPolicy({ allowed: [{ script: "x", coverage: "c" }] })).toEqual([
      "workersDev.allowed[0] (x): missing reason",
    ]);
    expect(validateWorkersDevPolicy({ allowed: [{ script: "x", reason: "r" }] })).toEqual([
      "workersDev.allowed[0] (x): missing coverage pointer",
    ]);
    expect(validateWorkersDevPolicy({ allowed: [{ script: "x", reason: "  ", coverage: "  " }] })).toHaveLength(2);
  });

  it("rejects duplicates, bad names, and non-array shapes", () => {
    expect(validateWorkersDevPolicy({ allowed: [
      { script: "dup", reason: "r", coverage: "c" },
      { script: "dup", reason: "r", coverage: "c" },
    ] })).toEqual(["workersDev.allowed[1] (dup): duplicate script"]);
    expect(validateWorkersDevPolicy({ allowed: [{ script: "Bad Name", reason: "r", coverage: "c" }] }))
      .toEqual(["workersDev.allowed[0] (Bad Name): invalid script name"]);
    expect(validateWorkersDevPolicy({ allowed: "nope" })).toEqual(["workersDev.allowed is not an array"]);
    expect(validateWorkersDevPolicy([])).toEqual(["workersDev is not an object"]);
    expect(validateWorkersDevPolicy(null)).toEqual(["workersDev is not an object"]);
  });

  it("accepts an EMPTY allowance list (a healthy account declares nothing)", () => {
    expect(validateWorkersDevPolicy({ allowed: [] })).toEqual([]);
  });
});

describe("the shipped inventory cannot carry an unfalsifiable workers.dev probe", () => {
  // Regression guard for the defect this replaces. Cloudflare answers 404
  // `error code: 1042` for every sibling *.workers.dev subrequest, enabled or
  // disabled, so ANY probe at such a hostname passes forever. Re-adding one is
  // the mistake to catch at review time, not in production.
  it("no check in config/monitors.json probes a *.workers.dev hostname", () => {
    const { checks } = loadChecks();
    for (const c of checks) {
      const host = new URL(c.url).hostname;
      expect(host.endsWith(".workers.dev"), `${c.name} probes ${host}; this Worker cannot see its real status (CF 1042)`).toBe(false);
    }
  });
});
