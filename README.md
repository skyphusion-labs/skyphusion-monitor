# skyphusion-monitor

External **security-posture + uptime** monitor: a standalone Cloudflare Worker (cron, every 5 min)
that probes the public skyphusion surfaces from Cloudflare's global edge. $0, no box to manage,
no cross-zone networking, global vantage.

> **Post-fleet (2026-09-25).** The Hetzner fleet was cut on 2026-09-24, and with it the internal
> Gatus board this Worker used to complement. That makes the separate-failure-domain argument
> STRONGER, not weaker: this is now the ONLY uptime and posture vantage on the estate, and its
> alert path deliberately runs entirely on services we do not host (Cloudflare cron -> Telegram,
> plus Healthchecks.io watching for the absence of a cron ping). Nothing in the alarm chain
> depends on infrastructure that could fail in the same event it is meant to report.

## What it checks

**The probe inventory is `config/monitors.json`** (monitor#42) -- **28 checks** (20 uptime,
8 posture), re-derived from live measurement rather than from recollection: every hostname is
resolved against two independent resolvers and probed anonymously before being listed or dropped
(the inventory was rebuilt that way on 2026-09-25, and `vivijure-demo` was retired the same way on
2026-10-19 when its hostname was deleted; see the `$comment` in that file for both).

**That total is 27 config rows plus ONE derived check, so do not expect it to equal
`checks.length`.** `COVER.workers-dev` is synthesised in `src/index.ts` (posture kind) rather than
listed as a row, because its subject is read from the Cloudflare API and not probed over HTTP. The
reconciliation is 27 + 1 = 28, and 1 of the 8 posture checks is the derived one.

Two kinds:

- **uptime** -- the public surfaces serve what an outsider should get: the skyphusion and
  vivijure sites, demos and panel shells, the MUD worlds (hollow, dustfall), the grid-hub
  federation door, the postern demo zone (apex and www redirect to demo),
  the court-record site (rockenhaus.net), GitHub Pages, and the search-MCP alive tripwire.
- **security posture** (a change = regression, alerted as SECURITY):
  - **`COVER.workers-dev` (derived coverage, fc#1194):** the ONE check here that is not a
    probe, because it cannot be one. Cloudflare blocks Worker-to-`workers.dev` subrequests
    inside the same account and answers `404 error code: 1042` for every such hostname,
    enabled and disabled alike, so the five workers.dev probes this replaces matched their
    expected 404 forever. Instead the check enumerates **every Worker in the account from the
    Cloudflare API** and asserts each one's authoritative `workers.dev` and preview-URL state
    against the allowance list in `config/monitors.json`. A Worker deployed tomorrow with
    `workers.dev` on turns the monitor RED without anyone remembering to add it. See
    "workers.dev coverage" below.
  - **F2 Access gates:** anonymous fetches must hit the Access login **302** (or 401/403) on
    vivijure (the cast and modules APIs) -- a
    `200`/app markup means the gate dropped. **Exception -- play is public:**
    `F2.play-public` expects **200** (`AUTH_MODE=public`, first-party auth; Access retired on
    play).
  - **AUTH self-auth tripwires:** in-worker auth must keep answering **401/403** anonymously
    (the postern custom domain, the search-internal MCP door, the hosted studio MCP
    door at studio-mcp.vivijure.com, the studio control-plane API).
    The old local-studio MCP hostname is retired (local studio no longer public).
    These are all CUSTOM-domain hostnames, which this vantage
    CAN read honestly. Self-auth on a `*.workers.dev` hostname (slate-search, slate-logs,
    sidvicious-search) is NOT probeable from here and is currently UNCOVERED (the fleet Gatus
    vantage that was to carry it, monitor#44, is gone); their workers.dev *state* is asserted
    by `COVER.workers-dev`.
  - **Dead hostnames are removed, not left to rot.** A check against a hostname that no
    longer resolves is not a dormant check; it is a permanent guaranteed failure, and a board
    that is always red is how a real outage gets lost. The 2026-09-25 rebuild dropped nine
    such checks (auth, ntfy, analytics, chat, chat-plus, search, grafana, all NXDOMAIN on two
    resolvers, plus the status board whose DNS record then resolved to a CF 530). On 2026-12-04
    `status.skyphusion.org` was NXDOMAIN with no record in the zone. It now serves this Worker's
    public status page (see "Status page" below).

### Adding or changing a check (one place)

Edit `config/monitors.json` -- schema is `CheckConfig` in `src/validate.ts` (`name`, `url`
https-only, `ok[]`, `kind: uptime|posture`, optional `bodyMustNotInclude[]`,
`requireHeaders{}`, `note`, `timeoutMs`). CI validates the file (`tests/config.test.ts`:
parseable, unique names, posture-allowing-2xx must carry a content assertion) and the
tagged deploy ships it (`v*`; a bare merge to main never redeploys). `src/index.ts` is the engine only -- zero estate hostnames in
source. At runtime an invalid inventory **fails closed**: `/health` flips RED, one `urgent`
alert fires (KV-deduped 6h), and no empty check set ever runs silently.

Operational knobs are wrangler `[vars]` with safe in-code defaults (`src/config.ts`):
`FETCH_TIMEOUT_MS`, `RETRY_DELAY_MS`, `HEALTH_STALE_MIN`, `CERT_WARN_DAYS`,
`CERT_CHECK_INTERVAL_HOURS`, `WORKERSDEV_SWEEP_INTERVAL_MIN`, `DEADMAN_FROM`, `PROBE_USER_AGENT`.

### Removing a check

Remove a dead hostname from `config/monitors.json`. Before that change lands, grep the estate for the hostname. File an issue in each repo that still names it. A shipped client matters most, because an app-store build is not fixed by a deploy.

Do not add that grep to this repo's CI. A failure in another repo is not a failure this repo can repair.

## Status page (monitor#133)

`status.skyphusion.org` serves a public status page from this Worker. It is a view of the
results the cron already measures. It is not a second checker.

- `/` is the HTML page. `/api/status.json` is the same data as JSON. Both are GET or HEAD only.
- Host routing fails closed. The full route table (`/health`, `/run`, and any later route)
  answers ONLY on the `MONITOR_HOST` var (`monitor.skyphusion.org`). Every other host,
  `status.skyphusion.org` included, serves those two paths and answers 404 to every other path.
  The compare ignores case and trailing dots. An unset or mistyped `MONITOR_HOST` makes every
  host status-only, so it shrinks the surface and never widens it. CI holds `MONITOR_HOST` set
  and equal to an uncommented custom-domain route, so `/health` stays reachable.
- For `npm run dev`, put `MONITOR_HOST=localhost` in `.dev.vars` to reach `/health` and `/run`.
- History read from KV is sanitized: a sample or bucket that is not a finite number is dropped,
  so a bad KV value cannot put markup in the page or crash it.
- Caching: `cache-control: max-age=60` is a browser cache only. The one KV read uses
  `cacheTtl: 60`, so each Cloudflare location holds the value up to 60 seconds. The page can
  lag the last run by up to that minute.
- Each surface shows its state, its last response time, the last 50 results (about 4 hours),
  uptime for 24 hours, 7 days and 30 days, average response time, and a 90-day daily bar.
- The page shows ONLY the uptime checks named in `statusPage` in `config/monitors.json`, under
  the label given there. Validation refuses a posture check in that list. An unknown or
  repeated name makes the block invalid, and an invalid block shows no page.
- The page never shows a probe URL, a failure reason, or a check name.
- When the last recorded run is older than `HEALTH_STALE_MIN`, the banner says "Status unknown",
  not "operational".
- Each cron run writes one more KV key (`status-history`), so about 288 more KV writes a day.
  A failed write is logged and never changes the probe verdict, alerting or the dead-man.

**Limit:** the page runs on Cloudflare. A Cloudflare-wide outage takes it down with the
surfaces it reports. The alert for that case comes from off Cloudflare: the cron stops, the
`HC_CRON_PING_URL` ping stops, and Healthchecks.io pages. No second off-Cloudflare probe is
added, so during such an outage the public page is dark and the page to the operator still
goes out.

Design ideas (no code) come from UptimeFlare (Apache 2.0, active in 2026-10) and
cf-workers-status-page (MIT, last commit 2023-06). Gatus is the model for the recent-results bar.
UptimeFlare was considered as a replacement and declined: its Telegram path is a generic
webhook with the bot token in its config file, it cannot assert a response header, and it has
none of the posture, coverage or mute controls in this Worker.

## Alerting
Sends to **Telegram**, via the bot Conrad already runs (`skyphusion-gatus`), ONLY when a check
fails its expectation (quiet when healthy). Posture regressions are prefixed `[URGENT]`.

**Telegram by ruling, not by default (fc#2172, 2026-09-26):** *"Telegram as the primary with
postern email as the secondary."* The previous target was public **ntfy.sh**, which was
DECLINED: alert bodies name hostnames, service names and failure modes, i.e. estate topology,
which is exactly the category the pre-public scans exist to keep out of third-party hands, and
ntfy.sh was a NEW vendor for a problem two already-trusted ones solve. Telegram is already
trusted in this estate, so this widens nothing.

The path is still cloud -> cloud -> phone, which is the part that was always right: an alert
channel running on our own infrastructure is not a channel, it is a second thing to lose in the
same outage.

**REUSE the one bot.** `GATUS_TELEGRAM_BOT_TOKEN` and `GATUS_TELEGRAM_CHAT_ID` are the names the
fleet-era Gatus runbook already used, on purpose. A second bot pointed at the same human is two
things to keep alive, and one of them rots silently.

**Secondary (postern email) is NOT wired yet, and that is deliberate.** It is blocked on
fc#2093: postern outbound send is broken today (`E_DELIVERY_FAILED` / relay upstream 530, the
relay was a fleet host). A secondary declared before it can deliver is mute from birth, which is
the arriving-but-unwatched failure in a new costume.

### Mute is a FAILURE, not a quiet day (fc#2079)
This Worker was found **red and silent**: three checks failing, self-marked sick, and every page
going to a host answering 530. That is the worst state a monitor can be in, because every other
defect surfaces as an alert and a defect in alerting surfaces as nothing. Three mechanisms now
make it impossible to be in that state unobserved:

- **`notify()` returns a verdict.** It used to await `fetch` and discard the `Response`, so a 401
  from a rotated token or a 403 from a blocked bot looked exactly like a delivered page. It now
  returns `false` on any non-2xx, on a throw, and on an unconfigured transport.
- **`/health` reports `alerting: "ok" | "mute"`, and a mute flips it RED with zero check
  failures.** An unset channel is a broken monitor on a quiet day; waiting for an outage to find
  out is how this happened.
- **A mute channel SUPPRESSES the cron dead-man ping**, so Healthchecks.io (an independent
  failure domain that does not share our fate) pages about the monitor itself. A self-check
  cannot detect the class where the instrument that would report the failure is the one that
  failed, so a second observer does it.

`tests/notify.test.ts` holds all three, and each was watched going RED against the previous
behaviour before being trusted (revert the response check and the mute-sick term: 4 tests fail).

### Mute is the LAST delivery outcome, not this run's (monitor#100)
`alertingMute` used to be recomputed per run from "was a send attempted, and did it fail". A run
with nothing alertable attempts no send, so it read NOT mute even when the last page had failed. A
standing workers.dev coverage failure pages hourly, so that was 11 runs in 12: the dead-man ping
went out and a dead Telegram channel looked healthy to HC.io and `/health` alike.

- Every real send records its outcome in KV (`alert-delivery`). A run that sends nothing reads that
  record, so a dead channel stays mute, and the ping stays withheld, on every run. A later
  successful send clears it.
- A daily Telegram `getMe` probe (`alert-probe`, about every 20h, 1 subrequest, no message to a
  human) finds a revoked token on a quiet day. It clears only a failure the probe itself found.
- The record is tied to a truncated hash of the token and chat id, so rotating the secret discards
  a stale failure. The hash is never the token, and no log line carries the url.
- **Known gap, by design:** `getMe` sees the token, not the chat. A blocked bot or a wrong chat id
  is found only by a real send, so on a quiet estate it is found at the next real alert. A daily
  heartbeat message would close it and was declined (an unsolicited page, Conrad's noise policy,
  fc#2172).

`tests/alert-delivery.test.ts` holds this. The first test was watched RED against the previous
behaviour (second run read `alertingMute: false` after a failed send), and dropping the
persisted-outcome read turns three tests red.

## Config / deploy
- Bindings are mirrored in `src/env.ts` (hand-authored Env).
- `account_id` comes from `CLOUDFLARE_ACCOUNT_ID` at deploy time; it never reaches the runtime.
- **Runtime secrets, each per-function, set once via `wrangler secret put`. Deleting a Worker
  script deletes all of them, so a restore that sets only the obvious one comes up mute.**
  Set them BEFORE the first tagged deploy; the ordering is not cosmetic, because a Worker whose
  cron is live but whose alert channel is unset is worse than no Worker at all (it looks healthy
  and cannot page).

  | secret | required | unset behaviour |
  |---|---|---|
  | `GATUS_TELEGRAM_BOT_TOKEN` | **yes** | alerting MUTE: `/health` RED, cron dead-man ping SUPPRESSED so HC.io pages |
  | `GATUS_TELEGRAM_CHAT_ID` | **yes** | same as above; both are required and neither is optional |
  | `HC_CRON_PING_URL` | **yes** | no monitor-liveness dead-man at all |
  | `CF_WORKERS_READ_TOKEN` + `CF_ACCOUNT_ID` | **yes** | `COVER.workers-dev` fails CLOSED and pages hourly; deliberate, since an absent credential must not read as "nothing exposed" |
  | `CF_CERT_READ_TOKEN` | no | cert-expiry probe reports `cert.probeError` on `/health` (info-only) |
  | `HC_DEADMAN_PING_URL` | **no, currently DORMANT** | `email()` no-ops. Its sender was a fleet cron (`mail-relay-deadman.sh`) that no longer exists, so setting it would create a check that can only page. Leave unset until a replacement sender exists. |
- Cron `*/5 * * * *`. Cron primary; public hosts `monitor.skyphusion.org` and `status.skyphusion.org`. `/` and `/api/status.json` serve the status page on both. `/health` and gated `/run?key=` are on `monitor.skyphusion.org` only.

## TLS cert-expiry probe (monitor#3 part 2)
Workers `fetch` cannot read the peer cert, so expiry comes from the CF API instead: a daily
(KV-gated, ~20h interval) sweep lists the account's active zones and each zone's
`ssl/certificate_packs`, and warns (non-urgent) when any ACTIVE cert is within
14 days of `expires_on`. Info-only on `/health` (`cert: {soonestDays, warned, notifyFailed, probeError,
ageSec}`; never flips status -- Universal SSL auto-renews ~30d out, and a fully-expired cert
already fails the uptime probes). Auth via `CF_CERT_READ_TOKEN`, a READ-scoped per-function
CF token (Zone Read + SSL and Certificates Read only); unset -> `probeError` on `/health` (#101). A probe
error is recorded to KV (visible on `/health`) and retried at the next daily window, never
paged: the surfaces themselves stay covered by the uptime checks.

## workers.dev coverage (fc#1194 / fc#1180 F2)

Cloudflare Access binds a **hostname**, so an Access policy on a custom domain never covers
`<script>.<subdomain>.workers.dev` for the same Worker, and no zone WAF rule or rate limit
reaches it either. The old tripwires named three Workers that already had it off and none of
the ones that had it on, and reported green throughout a live exposure (fc#1180 F1/F2).

This check makes coverage **derived, not declared**:

1. enumerate every Worker in the account (`/accounts/{id}/workers/scripts`);
2. read each one's authoritative `enabled` / `previews_enabled` (`.../subdomain`);
3. assess against `workersDev.allowed` in `config/monitors.json`.

It FAILS (posture, `/health` RED) on any of: a Worker with `workers.dev` or preview URLs on and
no allowance; an allowance whose Worker no longer has it on (a stale allowance must not rot into
a permanent silent pass); an allowance naming a Worker that does not exist; a zero-length
enumeration (an empty success is indistinguishable from a permission gap -- fc#1180 F5); a
truncated enumeration; a non-boolean state from the API; a missing credential; a verdict that
stopped refreshing. There is deliberately **no path where this degrades to a quiet skip**.

An entry in `workersDev.allowed` RECORDS an exposure, it does not bless it: each allowed Worker
depends on its own code staying correct forever with no platform gate behind it. Every entry
carries a reason and a pointer to what actually covers it.

`workersDev.allowedPrefixes` allows every Worker whose name starts with a prefix. It exists for
one estate: the WordPress / Workers-for-Platforms Workers (`wp-`), which use workers.dev by
Conrad's ruling (fc#2079) and are created and deleted all the time. With one exact entry per
Worker, each create and each delete paged a false `[SEC]` posture regression. The limit: a
prefix entry never goes stale and never reports a deleted Worker, and any Worker named `wp-*`
can enable workers.dev or preview URLs with no page. A long-lived `wp-*` Worker such as
`wp-dispatch` loses its pinned state too: a preview-URL flip there is silent. The coverage
summary in the `/run` payload names every exposed Worker that rides a prefix, so the exposure is
silent but not invisible. A prefix is three or more characters and ends in `-`. An exact entry or
a prefix that another prefix already covers is a config error.

Auth via `CF_WORKERS_READ_TOKEN` (Account > Workers Scripts > **Read** only) and `CF_ACCOUNT_ID`,
both per-function secrets. The sweep runs at most hourly (`WORKERSDEV_SWEEP_INTERVAL_MIN`,
default 60) and its verdict is projected into every 5-minute run, so `/health` stays RED between
sweeps while a standing failure pages hourly rather than every 5 minutes. `/health` exposes
counts only (`coverage: {ok, scripts, allowed, enabled, probeError, ageSec}`) -- never script
names, same rule as check names and zone names.

**What it still cannot see:** whether an allowed Worker's own auth is actually working. This
vantage cannot probe a `*.workers.dev` hostname at all, so "declared" is not "verified"; that
half is currently uncovered (the fleet Gatus vantage, monitor#44, is gone). It also cannot see Workers outside this
account, Pages projects, or a Worker exposed through a route on a zone it does not enumerate.

## Azure resource age (monitor#184)

The `AZURE.age` posture check reads one Azure resource group. It only reads. It never deletes.

It is red when:

- a virtual machine, VM extension, disk, network interface or public IP address is older than
  `AZURE_AGE_MAX_MINUTES` (default 120);
- the group has a type that is not on the list in `src/azure-age.ts` (virtual networks, network
  security groups and compute galleries have no age limit);
- a short-lived resource has no creation time;
- the group cannot be read 3 times in a row, or has never been read;
- a secret is missing or malformed (state UNKNOWN).

Names and tags do not change the result. The sweep runs every `AZURE_AGE_SWEEP_INTERVAL_MIN`
minutes (default 5, maximum 10). It runs before the probes. It sends its own alert when the result
changes, and again each hour while it is red.

The check has its own dead-man ping (`AZURE_AGE_PING_URL`). The ping means that the check works:
it is sent after a complete read and check, also when the group is red. It is not sent when the
read fails, when a secret is bad, or when a resource has no creation time. Set the ping check
period to the sweep interval, and give it an alert path that does not go through Cloudflare.

`AZURE_AGE_CHECK = "off"` is the only value that stops the check. While it is on, all six secrets
must be set. `deploy.yml` sets each one on a tag deploy from the GitHub secret of the same name,
and fails before the deploy if one is empty: `AZURE_AGE_TENANT_ID`, `AZURE_AGE_CLIENT_ID`,
`AZURE_AGE_CLIENT_SECRET`, `AZURE_AGE_SUBSCRIPTION_ID`, `AZURE_AGE_RESOURCE_GROUP`,
`AZURE_AGE_PING_URL` (an `https://hc-ping.com/` URL). Give the login the Reader role on that one
group and nothing else.

`/health` shows only `resourceAge: {ok, failedReads, ageSec}`.

Limits:

- An empty group is green. A wrong group name that exists and is empty is also green.
- It sees only what the Azure resource list returns for that group. It does not see other groups,
  role assignments or deployment records.
- It shares the Cloudflare account and cron with this Worker. Only the outside ping reports a
  Worker, cron or account that stopped.

## Follow-ups (v2)
- ~~TLS cert-expiry checks~~ DONE (monitor#3 part 2, above).
- ~~Dead-mans-switch~~ scheduled-run HC.io ping (monitor#3 part 1) is the live one. The
  mail-delivery dead-man (#278) is **DORMANT**: its sender was a fleet cron that died on
  2026-09-24, so the code path stays (it no-ops on an unset secret) but the HC check must not
  be wired until something sends again. Retiring it properly, or re-pointing it at a
  Cloudflare-side sender, is an open decision.
- ~~Widen posture checks as more Access-gated surfaces land~~ DONE (monitor#42: full live
  inventory + config-driven checks; new surfaces are a `config/monitors.json` edit).
- Optional: alert title/priority/tag policy as config (still inline in the engine).
- Self-auth coverage for the allowed `*.workers.dev` hostnames. Unprobeable from this Worker by
  construction (CF 1042), and the fleet Gatus vantage that used to carry it (monitor#44) is
  gone, so this is currently UNCOVERED rather than covered elsewhere. Do not read monitor#44 as
  a live compensating control anywhere in this repo.
- Re-reconcile the `workersDev` allowance list against the account. It was last checked on
  2026-08-15 and cannot be verified without `CF_WORKERS_READ_TOKEN`.

## Who this is for

Anyone running a small estate of public surfaces who wants an **independent** vantage on uptime
and on auth-gate regressions: one cron Worker, a config file of expectations, and an alert path
that does not share a failure domain with the thing it watches.

## Links

- **Skyphusion Labs:** https://skyphusion.org · **Org:** https://github.com/skyphusion-labs

## License

[AGPL-3.0-only](LICENSE) (C) 2026 Conrad Rockenhaus. Run a modified version as a network service and the AGPL has you offer users the corresponding source. See [NOTICE](NOTICE).

## Open conformance round (pagefeather#4764)

The `ROUND.open` posture check watches the conformance rounds of pagefeather from outside GitHub
Actions. A round writes one marker object, `run/open/<run id>`, in the R2 bucket
`pf-conformance-open`. The check only reads. It never deletes. It runs every 10 minutes.

It reads the object `run/canary`, lists `run/open/` and reads each marker. It is red when:

- a marker is one hour past its deadline, or is older than 93600 seconds (`MAX_OPEN_S`, the same
  number as `tests/conformance/round/marker.py` in pagefeather);
- it could not measure: a secret is unset or malformed, the canary is missing, the list is not
  complete or holds more than 10 markers, or a marker does not parse. These are red at once. A read
  that does not answer keeps the last verdict two times and is red the third time.

The alert holds fixed text, run ids and hours. `/health` holds the field `watch`: the verdict and
the number of markers, with no run id.

The check has its own dead-man ping (`CONFORMANCE_OPEN_PING_URL`). It is sent only after the canary,
the list and every marker were read, also when the result is red.

`CONFORMANCE_ROUND_CHECK = "off"` is the only value that stops the check. While it is on, all four
secrets must be set. `deploy.yml` sets them from the GitHub secrets of the same names and fails
before the deploy if one is empty: `CONFORMANCE_OPEN_R2_ENDPOINT`
(`https://<account id>.r2.cloudflarestorage.com`), `CONFORMANCE_OPEN_R2_ACCESS_KEY_ID`,
`CONFORMANCE_OPEN_R2_SECRET_ACCESS_KEY`, `CONFORMANCE_OPEN_PING_URL` (an `https://hc-ping.com/`
URL).

The credential is one R2 token with Object Read on that one bucket, with an end date. When it ends,
the check is red as "could not measure". To rotate: make a new token, set the two GitHub secrets,
publish a tag, read `/health`, then delete the old token and read it gone.

Limits:

- It sees only what a marker says. It does not read the record of the round.
- If pagefeather stops writing markers, the check stays green.
- A holder of the write credential of the bucket can hide a round by a delete.
- It uses the same Cloudflare as the bucket. An outage of both shows only through the dead-man.
