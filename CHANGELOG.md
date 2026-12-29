# Changelog

## Unreleased

## v0.11.0

### Added

- The `ROUND.open` check: a read-only check of the open-round markers of the pagefeather conformance
  suite (skyphusion-labs/pagefeather#4764). It is on by default in `wrangler.toml`. The next tag
  deploy fails unless the four `CONFORMANCE_OPEN_*` GitHub secrets are set. See "Open conformance
  round" in the README for the limits.

## v0.10.0

### Fixed

- `deploy.yml` checks that every Worker secret is present before it deploys (#186). Before, a
  missing secret failed the run after the new Worker was live.

### Added

- The `AZURE.age` check (#184): a read-only age sweep of one Azure resource group, with its own
  alert and its own dead-man ping. It is on by default in `wrangler.toml`. The next tag deploy
  fails unless the six `AZURE_AGE_*` GitHub secrets are set. See "Azure resource age" in the
  README for the limits.

## v0.9.10

### Fixed

- The `COVER.workers-dev` posture check stops paging a false `[SEC]` posture regression for
  WordPress dev Workers (#177). A new `workersDev.allowedPrefixes` list allows every Worker whose
  name starts with `wp-` (fc#2079). A prefix entry never goes stale and never reports a deleted
  Worker. The stale `wp-pc1202a` entry (Worker deleted) is gone.
- Limit: any `wp-*` Worker can enable workers.dev or preview URLs with no page. The `/run`
  coverage summary names each exposed Worker that rides a prefix.

## v0.9.9

### Fixed

- Removed the two TEMPORARY workers.dev allowances for the fleet-chezmoi#2711 ingest benchmark
  (`common-thread-bench`, `common-thread-bench-placed`). Both Workers were deleted at the
  benchmark teardown on 2026-12-04 and read back 404, so the entries went stale
  (`allowance-without-script`).

## v0.9.8

### Security

Follow-up hardening from the ERNST-MON165 re-review of #165. All five findings were non-blocking.

- Tests hold the host compare exact. `evilmonitor.example.test` and
  `monitor.example.test.evil.test` get 404 on `/health`, so a suffix or prefix compare fails CI.
- The `wrangler.toml` pin test reads TOML tables. It accepts `MONITOR_HOST` only in the
  top-level `[vars]` table, and custom-domain routes only at the top level. A var moved under
  `[env.x.vars]` now fails CI.
- `parseHistory` refuses a raw value over 1,000,000 characters and returns an empty history.
  Real history is tens of kB. `foldRun` now drops day keys dated after today, as well as days
  before the 90-day window.
- `parseHistory` skips a `__proto__` key, so a KV value cannot set the prototype of a map.
  JSON output is unchanged.
- A test holds that a bucket with `total < up` is dropped.

### Fixed

- `COVER.workers-dev`: declare `common-thread-bench`, `common-thread-bench-placed` (TEMPORARY,
  fleet-chezmoi#2711 bench), `postern-canary-sender` (postern#987) and `wp-pc1202a` (WfP estate);
  drop `wp-wc1202c`, `wp-wc1202r` and `wp-wc1202w`, which no longer exist (#170). The sweep had
  failed since 2026-12-04, so `/health` read 503.

## v0.9.7

### Security

- Host routing now fails closed (ERNST-MON160 finding 1). The full route table answers only on
  `MONITOR_HOST` (`monitor.skyphusion.org`); every other host gets `/` and `/api/status.json`
  and 404 elsewhere. The old rule limited only an exact `STATUS_HOST` match, so
  `status.skyphusion.org.` (trailing dot) reached `/health`. `STATUS_HOST` is removed.
- The status history read from KV is sanitized (finding 3). Non-numeric or out-of-range values
  are dropped before render, so a bad KV value cannot put markup in the page or 500 it.
- The `wrangler.toml` pin test ignores commented-out lines (finding 2).

## v0.9.6

### Added

- Public status page on `status.skyphusion.org` (#133). `/` renders the allowlisted uptime
  checks from `statusPage` in `config/monitors.json`: state, response time, the last 50 results,
  24h / 7d / 30d uptime and a 90-day daily bar. `/api/status.json` serves the same data. Posture
  checks are refused by validation. Each run writes one more KV key (`status-history`).
  On `status.skyphusion.org` every other path answers 404, `/health` and `/run` included.
- `/` on `monitor.skyphusion.org` now serves the status page instead of the fixed string
  `skyphusion-monitor`. Other unknown paths on that host still answer the fixed string.

## v0.9.5

### Fixed

- `COVER.workers-dev`: drop the `sb1114l-dbcopy` allowance (#161). The Worker was disabled and
  deleted on 2026-12-04 (fleet-chezmoi#2675), and an allowance that names a missing script fails
  the check by design. Config only: it reaches the live Worker on this tag deploy.

## v0.9.4

### Fixed

- `COVER.workers-dev` allowance reconciled with the live account again (#157, #158). The lead
  read all 82 scripts from the Cloudflare API on 2026-12-03. Record `wp-wc1202c`, `wp-wc1202r` and
  `wp-wc1202w`. Drop 10 entries whose Worker is gone and `wp-ggc-test`, which no longer answers on
  workers.dev. `/health` was 503 (`coverage.ok: false`). Config only: it reaches the live Worker
  on this tag deploy.

### Dependencies

- vitest toolchain group (#156).

## v0.9.3

### Fixed

- `COVER.workers-dev` allowance matches the live account again (#152, #153). Add seven
  undeclared `*.workers.dev` exposures and drop the stale `wp-fdprobe1112c` entry after
  that Worker was deleted. Config only: it reaches the live Worker on this tag deploy.

## v0.9.2

### Removed

- Drop `search-mcp-alive` and `AUTH.search-internal.mcp` from the probe inventory after hosted search-mcp retirement (#150, search-mcp#156). Leave `slate-search` and `sidvicious-search` workers.dev coverage alone.

## v0.9.1

### Fixed

- The workers.dev policy allows `wp-fdprobe1112c`, kept on purpose as the reproducer for Cloudflare support case 02430361 (WfP #291), and drops the allowances of `wp-woo-c1` and `wp-woo-c1b`, which read back 404 and are not in the account's script list (#143). Remove the `wp-fdprobe1112c` entry in the same change that deletes the Worker, when the case closes. Config only: it reaches the live Worker on the tag deploy.

## v0.9.0

### Fixed

- `alertingMute` reads the persisted outcome of the LAST alert send, not only this run's (#100). A run with no alertable failure attempts no send, so a dead Telegram channel read healthy on 11 runs in 12 while the workers.dev coverage failure was standing, and the cron dead-man ping kept going out. Outcomes live in the `alert-delivery` KV key, tied to a hash of the credential pair so a rotated secret discards a stale failure.
- The cert-expiry probe records whether its warning was DELIVERED (#101). The `cert-check` state advanced before `notify()` ran and its result was dropped, so a failed warning was invisible for the 20h window. `/health` `cert.notifyFailed` now shows it. The state still advances either way, so a failing Telegram does not repeat the 1+N zone sweep every run.
- An unset `CF_CERT_READ_TOKEN` is reported as `cert.probeError` on `/health` instead of a silent no-op (#101). Both stay info-only and never flip `ok`.

### Added

- A daily Telegram `getMe` probe (`alert-probe`) finds a revoked bot token on a quiet day (#100). It does not see a blocked bot or a wrong chat id; that gap is documented in the README.

### Notes

- The Workers plan is Paid (measured 2026-11-12: the account subscriptions list `workers_paid`, state Paid), so the 1000 subrequest limit applies and the sweep needs no cap (#101).

## v0.8.3

### Fixed

- The workers.dev policy drops the allowances of four Workers deleted on 2026-11-12 (#138, fleet-chezmoi#2620): `mt5-risk-agent` (its source was removed by straightedge#1119, and it had no invocations on 11-11 or 11-12) and the probes `wp-cacheprobe`, `wp-cacheprobe-direct` and `wp-probe`. `tests/coverage.test.ts` no longer pins `mt5-risk-agent`.

### Docs

- `CLAUDE.md` states the bump-at-release convention (fc#1766, #137).

## v0.8.2

### Added

- A `bodyMustInclude` check field: the body must contain every listed marker (exact substring), or the check FAILS even on an allowed status. Without it, a check that allows `200` cannot tell the site it means from any other `200` on the hostname, such as a parked page, a default route or the wrong Worker.
  - `postern-apex` and `postern-www` now assert `<title>Postern: email for humans and agents`.
  - Measured 2026-11-11: the marker is present on both hostnames and absent on `demo.posternonline.com`, which also answers `200`, so the field discriminates.
- `tests/dead-hostnames.test.ts` (#132): fails if a retired hostname (fleet, analytics, status, the removed demo) reappears as a check target. Mutation-checked: injecting an `analytics.skyphusion.org` check turns it red.

### Fixed

- The required `coverage` job now runs `npm test` directly (#132). It chose its command with `npm run --silent | grep`, which prints nothing on npm 10, so it fell through to an echo and passed without running any test (run 43057444831). Proven both ways: a throwaway broken assertion made it red (run 43057823625), and the revert made it green.
- `COVER.workers-dev` was red on `/health` (23 Workers enabled, 22 allowed): `workersDev.allowed` now records `wp-ggc-test`, the ggc.sh WooCommerce test site (wordpress-on-cloudflare#279, phase A) (#135). The entry must be removed when the test site is torn down.

### Changed

- README.md and CLAUDE.md say the fleet Gatus vantage (monitor#44) is gone and its ground uncovered, and no longer name the dead chat, search, analytics and grafana hostnames or crew-bus as live (#132).
- Third-party actions are pinned by commit SHA (#134).

## v0.8.1

### Fixed

- `postern-apex` and `postern-www` expect `200`. Since 2026-11-11 00:23Z both hostnames serve the postern marketing site (Worker `postern-site`) instead of redirecting to the demo, so the old `301/308` expectation paged on a healthy site.

## v0.8.0

### Added

- `SCHED.ci`, a CI schedule liveness check (`src/schedule.ts`). Every 6 hours (`SCHEDULE_SWEEP_INTERVAL_MIN`, default 360), it reads the GitHub Actions runs API for one watched repository and FAILS when, over the last 24 hours, any run ended `startup_failure` or no scheduled run started at all.
  - Why: measured 2026-11-11, that repository had whole days on which every run failed to start. Its own scheduled freshness audit failed to start on the same days and stayed silent. This check runs on Cloudflare, so it does not share that fate.
  - Control: GitHub answers 0 for a status filter it does not understand. The sweep therefore cross-checks the filtered count against an unfiltered sample of the latest runs, and reports UNMEASURED when the two disagree.
  - UNMEASURED and failing: a missing credential, a malformed repository secret, an HTTP error, counts that do not add up, or a stale verdict.
  - New secrets: `GH_ACTIONS_READ_TOKEN` (Actions: Read on the watched repository only) and `GH_SCHEDULE_REPO` (`owner/repo`). The repository is named only in a secret. Alert text, `/health` (verdict word and counts only), and every committed file say "CI schedule".
  - Delivery: `deploy.yml` pushes both onto the Worker on the `v*` tag path, from the GitHub secrets `SKYPHUSION_MONITOR_CI_SCHEDULE_READ` (an org Actions secret; nobody holds its plaintext) and `GH_SCHEDULE_REPO` (a repo secret), with `wrangler secret put` reading stdin. A presence check fails the deploy if either is empty, and neither value is ever printed. `tests/deploy-workflow.test.ts` pins that step.

### Security

- `undici` override `7.29.0` -> `7.30.1` (#126). The override, added in #73 to clear an earlier alert, had since become a DOWNGRADE: wrangler's miniflare asks for exactly `7.30.1`. It held 11 open Dependabot alerts (5 high, 3 medium, 3 low), every one patched in `7.30.1` or earlier. `7.30.1` (published 2026-10-15) over `7.30.2` (2026-11-05), so that the pinned release is more than two weeks old. `npm audit`: 0 vulnerabilities. Dev and bundle toolchain only: undici is not in the deployed Worker bundle.

### Changed

- `config/monitors.json` `workersDev.allowed` drops the six vivijure media doors (`vivijure-audio-beat-sync`, `vivijure-audio-master`, `vivijure-audio-mix`, `vivijure-blender`, `vivijure-image-prep`, `vivijure-video-finish`). They were recorded, not blessed, while the doors still answered on `*.workers.dev` (fleet-chezmoi#2079). The doors now set `workers_dev = false` (skyphusion-labs/vivijure-cf#1401: vivijure-cf PR #1405, vivijure-blender PR #46), so an allowance for them would now be `allowance-stale`.

## v0.7.1

**fix(coverage): declare the 24 Workers that answer on workers.dev (fc#2079).**

v0.7.0's first live run paged SECURITY: `COVER.workers-dev: 35 finding(s) over 86 Worker(s)`.
Re-measured 2026-11-10T20:59Z with the runtime read token (`GET .../workers/scripts/{s}/subdomain`
over all 86 scripts, every read a 200 with real booleans): 28 have workers.dev enabled, 4 were
allowed, so 24 were undeclared. 11 of those 24 also have preview URLs on. 24 + 11 = 35, the
finding count in the page.

Conrad's ruling: the WordPress / Workers-for-Platforms Workers use workers.dev by design, so the
fix is to DECLARE, not disable. This release adds 24 allowances, by class:

- 15 WordPress / WfP Workers: deliberate, by the ruling.
- `straightedge-alerts` and `straightedge-fleet`: deliberate consumed doors (the desk calls
  `straightedge-alerts.skyphusion.workers.dev`).
- `poly-styrene`: RECORDED, NOT BLESSED. No caller in any clone, but a Discord interactions
  endpoint lives in the Discord developer portal, which no clone shows.
- six vivijure media doors: RECORDED, NOT BLESSED. Each already answers on a custom domain behind
  its own bearer gate. Turning workers.dev off is vivijure-cf#1401, which removes these entries
  in the same window, or the monitor reports `allowance-stale`.

The list's rule stands: an entry RECORDS an exposure, it does not bless it. Each entry carries its
measured workers.dev and preview state.

## v0.7.0

> **Pre-ship correction, 2026-11-10 (fc#2079):** removed the `common-thread` uptime check before
> the first v0.7.0 deploy. common-thread hosting was torn down 2026-11-09 and
> `common-thread.skyphusion.org` is NXDOMAIN (measured 2026-11-10 on 1.1.1.1, with
> `skyphusion.org` returning 200 as a control). A local dry run of the inventory with no alert
> transport showed it as the only failing uptime check. Alerts are not de-duplicated per check,
> so shipping it would page every 5 minutes about a host that is gone on purpose.

**feat(restore): post-fleet rebuild -- inventory re-derived from measurement, alerting on Telegram.**

> **CORRECTION, 2026-09-26 (fc#2079 / fc#2172), made before v0.7.0 ever shipped.** The text below
> says alerting was repointed to **public ntfy.sh**. Conrad **declined that vendor** after it
> landed on `main` but before any tag was cut: alert bodies name hostnames, service names and
> failure modes, i.e. estate topology, which is the category the pre-public scans exist to keep
> out of third-party hands, and ntfy.sh was a NEW vendor for a problem two already-trusted ones
> solve. His ruling: *"Telegram as the primary with postern email as the secondary, that's why I
> have Telegram (skyphusion-gatus) setup as the primary alerting source."*
>
> So v0.7.0 ships **Telegram** via the bot he already runs, reusing the fleet-era credential names
> `GATUS_TELEGRAM_BOT_TOKEN` and `GATUS_TELEGRAM_CHAT_ID` (reuse, not a second bot). `NTFY_URL`,
> `MONITOR_TOPIC` and `NTFY_TOKEN` are gone from `Env`, `wrangler.toml` and the docs. The
> **postern email secondary is deliberately NOT wired**: it is blocked on fc#2093, because postern
> outbound send is broken today (`E_DELIVERY_FAILED` / relay upstream 530, the relay was a fleet
> host), and a secondary declared before it can deliver is mute from birth.
>
> **Three mechanisms added with it, because ntfy vs Telegram was never the real defect.** fc#2079
> found this Worker *red and silent*: failing checks, self-marked sick, every page going to a host
> answering 530. `notify()` awaited `fetch` and discarded the `Response`, so a 401 or a 403 was
> indistinguishable from a delivered page.
>
> 1. `notify()` now returns a delivery **verdict** (false on any non-2xx, on a throw, and on an
>    unconfigured transport). `alertTransport()` replaces `notifyTarget()`.
> 2. `/health` reports `alerting: "ok" | "mute"`, and a mute flips it **RED with zero check
>    failures**. An unset channel is a broken monitor on a quiet day; waiting for an outage to
>    discover it is how this happened.
> 3. A mute channel **suppresses the cron dead-man ping**, so Healthchecks.io -- an independent
>    failure domain that does not share our fate -- pages about the monitor itself. A self-check
>    cannot detect the class where the instrument that would report the failure is the one that
>    failed.
>
> All three are in `tests/notify.test.ts` and each was **watched going red**: reverting the
> response check and the mute-sick term fails 4 of them, 71 passing to 67.
>
> **NOT deployed by this change, and it cannot be from a crew seat.** Deploy is tag-only and the
> live script does not exist (see below). The four required runtime secrets must be set with
> `wrangler secret put` BEFORE the tag, and no crew seat holds any of them: the Telegram pair is
> absent from all **32** `crew-secrets` escrow manifests, and Workers-Scripts-Read (needed for
> `CF_WORKERS_READ_TOKEN`) returns **HTTP 403 on all three** crew Cloudflare tokens.

The Worker script was deleted in error on 2026-09-25 during the fleet teardown, having been
read as unwired because it had no route attached. It has no route BY DESIGN; it is
cron-triggered. Deleting a script also deletes its secrets, so this is a rebuild rather than a
redeploy, and the estate it was built for no longer exists.

**Alerting repointed to ntfy.sh, and the mute bug that repoint exposed.** `NTFY_URL` was the
self-hosted `ntfy.skyphusion.org`, which is gone. The off-box path must be cloud to cloud to
phone so it survives the loss of everything we host. Two changes that had to come with it:

- `notifyTarget()` (new, exported) replaces an inline guard that required `NTFY_TOKEN` before
  publishing anything. ntfy.sh takes an anonymous POST and there is no token, so on the new
  target that guard would have returned early on EVERY alert and left the monitor permanently
  and silently mute, with the cron firing, `/health` green and the dead-man satisfied. A
  monitor that cannot page is indistinguishable from an estate with nothing wrong.
  `tests/notify.test.ts` covers it and was watched failing against the old guard before the fix
  was accepted.
- `MONITOR_TOPIC` moved from `[vars]` to a SECRET. This repo is public and an unauthenticated
  ntfy.sh topic is protected only by its name, so a topic in a tracked file lets anyone page the
  phone or forge an all-clear.

**Inventory: 33 checks -> 29** (20 uptime + 13 posture -> 21 uptime + 8 posture). Every hostname
was resolved against two independent resolvers and probed anonymously on 2026-09-25 before being
kept, dropped or added; nothing here rests on recollection.

- REMOVED, 9 checks, dead surfaces: `authentik`, `ntfy`, `analytics-tracker`,
  `F2.analytics-access`, `F2.chat-access`, `F2.chatplus-access`, `F2.search-access`,
  `F2.grafana-access` (all NXDOMAIN on both resolvers), and `status-gatus` (DNS record still
  resolves, origin gone, CF 530). Same class as the v0.6.3 and v0.6.0 removals: a retired
  hostname is alert noise, not a posture finding.
- ADDED, 5 checks, each measured first: `common-thread` (200, real app; the fc#1194 removal was
  made while it was NXDOMAIN and no longer applies), `postern-demo`, `postern-apex` and
  `postern-www` (the public posternonline.com demo zone, apex and www 301 to demo), and
  `vivijure-panel` (panel shell root, 200, the same public-shell-with-self-authing-API shape as
  `studio-shell`).
- All 29 were driven through the real engine locally: 29 of 29 pass against the live estate,
  so the rebuilt inventory starts with zero standing failures.

**Known gaps, both credential-blocked and both documented rather than papered over:**
`COVER.workers-dev` fails closed without `CF_WORKERS_READ_TOKEN` + `CF_ACCOUNT_ID`, which is
correct behaviour (an absent credential must not read as "nothing exposed") but does page. The
`workersDev` allowance list cannot be reconciled against the account without that same token,
so it is left unchanged: an entry naming a missing script fails LOUDLY, whereas trimming the
list on a guess would manufacture a pass. The `#278` mail-delivery dead-man is DORMANT because
its sender was a fleet cron; `HC_DEADMAN_PING_URL` must stay unset until something sends again.

Docs: README and CLAUDE.md carry the post-fleet reality, including that `/health` has no
consumer now (Gatus was its only poller) and that any claim of a compensating "fleet Gatus
vantage" (monitor#44) is void.

**fix(inventory): retire the `vivijure-demo` probe, which can never go green again (monitor#112).**

Conrad ruled the public vivijure demo removed entirely, and the teardown deleted its Worker
script, D1, R2 bucket, AI Gateway and hostname. `demo.vivijure.com` answers NODATA on both
1.1.1.1 and 8.8.8.8 (NOERROR status, empty answer section, SOA only, no A and no CNAME), measured
off-Cloudflare and anonymously on 2026-10-19, so the check could never return 200 again. Same
permanent-failure class as the nine removed on 2026-09-25, and the rule the inventory's own
`$comment` already stated: a permanently failing board is how a real outage gets lost in the noise.

The inventory is **28 checks (20 uptime, 8 posture)**, re-measured from the parsed file rather than
decremented: 27 rows in `config/monitors.json` plus the one derived `COVER.workers-dev`. README
carried 29/21/8 and was CORRECT for 28 rows plus the derived check; it now states the
reconciliation explicitly, because confirming it meant reading `src/index.ts`.

Every one of the ten remaining vivijure checks was probed in the same pass and matched its own
`ok[]`, so none of them is touched. Trap recorded in the `$comment` for the next re-measurement:
reading only `dig`'s `status:` field reports NOERROR for a deleted name in a live zone and reads as
alive; read the ANSWER SECTION.

Not shipped by this merge. The deploy is tag-gated and the Worker is not currently deployed at all.

## v0.6.4

**fix(inventory): record `mt5-risk-agent` on the workers.dev allowance (#87).**

COVER.workers-dev went red after the 2026-09-10 deploy of `mt5-risk-agent`
(`enabled: 4` vs `allowed: 3`). That hostname is the consumed door for
`mt5-risk-bot` (`workers_dev: true`, anon `/ask` 401). The check was right;
the inventory was stale. Do not disable the hostname.

## v0.6.3

**fix(inventory): drop AUTH.studio-mcp.propagandhi.**

The local studio is no longer a public surface. DNS for
`studio-mcp-propagandhi.skyphusion.org` is gone; the CF edge still
answers 530. The posture check expected 401/403, so `/health` stayed
503 and Gatus paged. Same class as the v0.6.0 common-thread NXDOMAIN
removals: a retired hostname is alert noise, not a posture finding.

## v0.6.2

PATCH: dead-man email delivery (fc#1272: normalize From, await HC ping, flush from scheduled(), await KV writes), polyredos on the ping path, plus Cloudflare toolchain / nanoid / undici on main since v0.6.1.


## v0.6.1

**fix(health): `/health` sick includes uptime failures (#58).**

- Root cause: `sick = (last.posture ?? last.failures) > 0`. When `posture` was `0` and
  `failures` was `N` (uptime red, posture clean), nullish coalescing kept `0`, so `sick`
  stayed false and Gatus saw `ok: true` while the same payload reported `failures: N`.
- `sick` is now `(failures ?? 0) > 0 || !!configError`. `posture` remains a separate severity
  count; it no longer gates whether the board goes red.
- Unit test pins the live shape (`posture: 0, failures: 2`) and a CONTROL that the old form
  still evaluates false there.

## v0.6.0

**workers.dev coverage is now DERIVED from the Cloudflare API, not declared (fc#1194, fc#1180 F2).**

- Added `COVER.workers-dev`: enumerates every Worker in the account and asserts each one's
  authoritative `workers.dev` + preview-URL state against an allowance list. A Worker deployed
  tomorrow with `workers.dev` on turns the monitor RED instead of being invisible to it.
- Removed five probes that could not fail. Cloudflare blocks Worker-to-`workers.dev` subrequests
  inside the same account and answers `404 error code: 1042` for every such hostname, ENABLED and
  DISABLED alike (measured 2026-08-01 from a Worker in this account, with a custom-domain control
  returning a real 200 through the same code path). `F1.vivijure-workersdev.cast`,
  `F1.vivijure-workersdev.modules`, `F1.grid-hub-workersdev`, `F1.prism-workersdev` and
  `AUTH.email-inbound.messages` therefore matched their expected 404 forever.
- New fail-closed paths, none of which can degrade to a quiet skip: missing credential, HTTP
  error, success-with-zero-results, truncated enumeration, non-boolean API state, stale verdict.
- Removed the `common-thread-web` and `common-thread-backend` uptime checks: common-thread was
  shelved 2026-07-31 and both hostnames are NXDOMAIN, so both checks were permanent guaranteed
  failures (alert noise that would mask a real outage).
- New per-function secrets `CF_WORKERS_READ_TOKEN` (Workers Scripts:Read only) and
  `CF_ACCOUNT_ID`; new var `WORKERSDEV_SWEEP_INTERVAL_MIN` (default 60).
- `/health` gains a counts-only `coverage` block; script names never leave KV.

## v0.5.1

Release sync bump (2026-07-21). No functional changes in this tag.

