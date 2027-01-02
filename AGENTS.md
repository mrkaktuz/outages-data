# AGENTS.md — context for future work on outages-data

Operational context and hard-won facts for anyone (human or agent) continuing
this project. Read this before changing the collector. User-facing docs are in
`README.md` (Ukrainian).

## What this is

A universal collector of power-outage schedules. A GitHub Actions workflow runs
every ~5 minutes, renders provider sites with a headless browser, normalizes the
data into a stable JSON shape, and publishes it to the orphan **`data`** branch.
A separate Home Assistant integration (different repo, not here) will consume the
published JSON. Keep the parser provider-agnostic: shared core + one adapter per
provider.

## Repository layout

```
src/
  core/
    schema.js     SCHEMA_VERSION, STATUS/KIND/OUTAGE_TYPE consts, JSDoc typedefs
    time.js       Europe/Kyiv <-> instant (DST-aware), ISO 8601, mergeIntervals
    browser.js    Playwright session, light stealth, retry/backoff (CollectError)
    proxy.js      proxies: parse secrets, pick exit, local forwarder
    rotation.js   state between runs: whose turn, failures in a row
    secrets.js    registry of secret parts, cut out of logs and published messages
    http.js       plain HTTPS requests for sources without a browser
    ranges.js     strict "HH:MM - HH:MM" lists -> 12-queue schedules
    errors.js     CollectError (kept import-light so adapters don't load Playwright)
    pipeline.js   per-source orchestrate -> persist -> index -> run log -> notify
    publish.js    document/index builders, hashing, reconcile (no-churn), run log, badges
    notify.js     optional Telegram notifications (env-gated, best-effort)
    logger.js     stderr structured logs (LOG_LEVEL)
  sources/
    registry.js   list of adapters — add new sources here
    dtek/
      adapter.js     shared DTEK fetch (DisconSchedule) + HTML fallback
      lookup.js      address search, asked only when the page has no schedule
      normalize.js   DisconSchedule -> normalized schedule (also reused by ztoe)
      notice.js      "Увага" banner (.m-attention__text) HTML -> stable plain text
      dtek-krem.js   config: Kyiv region
    yasno/
      parse.js       YASNO planned-outages JSON -> schedule
      adapter.js     shared YASNO fetch (plain JSON API, no browser)
      kyiv.js        config: yasno-kyiv
      dnipro.js      config: yasno-dnipro, ДнЕМ + ЦЕК queues
    ztoe/
      parse.js       ztoe coloured HTML table -> DisconSchedule snapshot
      ztoe.js        adapter: Житомиробленерго (reuses dtek/normalize.js)
    mykolaiv/
      parse.js       off.energy.mk.ua JSON (queues+slots+series) -> schedule
      mykolaiv.js    adapter: Миколаївобленерго (plain JSON API, no browser)
    cherkasy/
      parse.js       news posts (title + text rows) -> schedule, strict
      cherkasy.js    adapter: Черкасиобленерго (site's news API, no browser)
    lviv/lviv.js     adapter + parser: Львівобленерго (menu API, generated text)
    ivano-frankivsk/ivano-frankivsk.js
                     adapter + parser: Прикарпаттяобленерго (JSON per queue)
    rivne/rivne.js   adapter + parser: Рівнеобленерго (HTML table)
  index.js        CLI entry (parse args -> runPipeline)
test/             node:test unit tests + fixtures (no browser needed)
.github/workflows/collect.yml   scheduled run -> publishes to data branch
data/ (orphan branch only)      <source>.json, index.json, log.jsonl, badges/<source>.json,
                                hidden/<source>.json (see "Hidden schedule")
```

Published data lives ONLY on the `data` branch, never on `main`. `main`'s
`.gitignore` excludes `/data/`.

The orphan **`web`** branch holds a static GitHub Pages viewer (`index.html`,
no build step): region + date selectors and a queues×hours grid with half-hour
detail. It fetches the `data` branch client-side via raw.githubusercontent.com
(CORS is open) and re-fetches every ~5 min, so Pages never needs rebuilding
for data updates — only for changes to the page itself. Pages must be enabled
once by the owner (Settings → Pages → Deploy from a branch → `web` / root; the
MCP token cannot change repo settings). Local dev: copy the data files into
`./data/` next to `index.html` and serve with `python3 -m http.server` — off
github.io the page auto-switches to that relative path.

## DTEK source — confirmed facts

All DTEK regions (`dtek-krem` Kyiv region, `dtek-kem` Kyiv city, `dtek-dnem`
Dnipropetrovsk, `dtek-oem` Odesa) are identical in structure; only the URL/region
differ, so they share `sources/dtek/adapter.js` via `createDtekAdapter`. Adding a
DTEK region = one `dtek-<host>.js` config (URL `https://www.dtek-<host>.com.ua/ua/shutdowns`)
+ a line in `registry.js`.

- **WAF: Imperva Incapsula.** A plain HTTP GET returns a ~212-byte stub with
  `<script src="/_Incapsula_Resource?...">` and sets `visid_incap_*` /
  `incap_ses_*` cookies. Real data only appears after the browser runs the JS
  challenge → a real browser (Playwright) is mandatory; `fetch`/`curl` cannot work.
- **Data lives in `window.DisconSchedule`** with two branches:
  - `preset.data[groupKey][dow][hour]` — weekly template.
    `dow` = ISO weekday `"1".."7"` (1=Mon), `hour` = `"1".."24"`.
  - `fact.data[unixSeconds][groupKey][hour]` — actual outages for specific dates.
    The timestamp key is **unix seconds**; `fact.today` and `fact.update` exist too.
  - `groupKey` is prefixed `GPV`, e.g. `"GPV1.1"` (we strip to label `"1.1"`).
  - `preset.sch_names[groupKey]` → human label, e.g. `"Черга 1.1"`.
  - `preset.time_zone[hour]` confirms hour `"1"` = 00:00–01:00 … `"24"` = 23:00–24:00.
  - `fact.update` (and `preset.updateFact`) = `"DD.MM.YYYY HH:mm"` → `sourceUpdatedAt`.
- **Hour codes** (`preset.time_type`): `yes` (power on, no interval), `no`
  (full-hour outage), `maybe` (full-hour possible), `first`/`second` (outage in
  1st/2nd half-hour), `mfirst`/`msecond` (possible in 1st/2nd half-hour).
- There is **no emergency/stabilization marker** in this payload — everything maps
  to `planned` (for off) / `possible`. The `emergency`/`stabilization` types exist
  in the schema for the future; `resolveFactType` reads a type field if one ever
  appears. The raw snapshot is preserved so nothing is lost if the shape changes.
- Counts seen live: dtek-krem ~12 queues (1.1–6.2), dtek-kem ~60–66 queues.
- All groups are read straight from `DisconSchedule`. The address search is a second
  way to the same data, see "Hidden schedule" below.

### Hidden schedule (lookup.js): a trap, not a source

During the emergency outages of 2026-12-29..31 dtek-krem's page opened without a
schedule (`DisconSchedule did not populate in time`), while other sites kept showing
one. Most likely it came from the site's own address search, which went on returning it.

- `POST /ua/ajax`, `method=getHomeNum`, fields `city` (absent in Kyiv), `street`,
  `updateFact`, headers `X-CSRF-Token` (from `<meta name="csrf-token">`) and
  `X-Requested-With`. One answer has `fact` for **every** queue, same as on the page
  (compared 2027-01-01), plus `show*` display flags and per-house outage reasons.
- Gotcha: without an **outdated** `updateFact` the answer has no `fact` at all.
- When a page opens with no schedule, the collector asks this once, for a neutral
  street (`address` in the config), by the same route as the page, at most once an hour
  per site (`hidden` in the state file). The answer goes to `hidden/<source>.json` on
  the `data` branch and a Telegram message is sent, again only when the search starts
  or stops returning the schedule.
- It must **not** get into `<source>.json` or `index.json`: the operator does not show
  this schedule, and under emergency outages it is not in force. The owner wants to see
  such a case first and then decide.
- Not triggered by block pages, the waiting room or a page without the form.

### Fetch behavior (adapter.js) — Incapsula bypass

Imperva **fingerprints headless Chromium and refuses to clear its JS challenge**,
so DTEK started returning only the ~965-byte stub (`<script
src="/_Incapsula_Resource?…">`, sets `visid_incap_*`/`incap_ses_*`, reloads).
Two things clear it:

1. **Headful browser under Xvfb.** `createSession` launches `headless:!HEADFUL`;
   CI sets `HEADFUL=1` and runs `xvfb-run -a node src/index.js`. A real on-screen
   Chromium passes the challenge that headless fails. `applyStealth` also masks
   `navigator.webdriver`, plugins/mimeTypes, WebGL vendor, permissions.
2. **Patient poll/reload loop** (replaces the old single `waitForFunction`, which
   died the instant Incapsula reloaded → fast false `WAF_BLOCKED`). Per attempt,
   until `DTEK_DATA_TIMEOUT_MS` (default 60000): read `DisconSchedule.preset.data`;
   if present → return it; if on a stub/challenge page (has `_Incapsula_Resource`
   or `<3000` chars) → wait ~3 s and `reload()` so the fresh cookies fetch the real
   page; else (real page, app JS still loading, e.g. "please wait" under load) →
   just wait. Only when the whole budget is exhausted do we try the inline-HTML
   fallback (`sliceBalanced`/`extractFromHtml`) and then classify `WAF_BLOCKED`.
   DTEK's **"heavy load" page** ("Сайт працює, але через велике навантаження
   треба трохи зачекати і сторінка завантажиться") is an **Imperva Waiting Room**,
   captured live 2026-11-03 through a Ukrainian IP. The main document is a ~1 KB
   shell, so by size it looks like the Incapsula stub; the text is inside an iframe
   (`/_Incapsula_Resource?CWUDNSAI=43&…&edet=47&…&wrid=378`, title «Кімната
   очікування»), which `page.content()` does not include. `wr.js` there polls
   `/_Incapsula_Resource?SWWRGTS=<wrid>` and calls
   `window.parent.location.reload(true)`, so the page loads the real schedule **by
   itself**. `onWaitingRoom` recognises the shell (`edet=47`/`wrid=`) or the text in
   any frame, and we **never reload** it. Once seen, the budget is extended to
   `DTEK_OVERLOAD_WAIT_MS` (default 300000) from that moment. If it still hasn't
   loaded → `TIMEOUT` with `retryable=false`, so `fetchWithRetry` doesn't repeat a
   5-min wait 3×; the next scheduled run tries again. Its own reload can flash a tiny
   document by, so after the room a stub is reloaded only following
   `OVERLOAD_RELOAD_GRACE_MS` (30 s) without it; every reload also re-reads the page
   first, since the state read before the 3 s pause may be stale. This wait was
   verified by replaying the captured page in real Chromium, not yet against a live
   queue, so watch the CI log for `DTEK overload page, waiting for it to load`, then
   `DTEK page loaded {reloads, sawOverload, waitedMs}`.
3. **Country block — cannot be waited out.** The Incapsula iframe with `edet=15`
   ("Ви намагаєтесь підключитися до сайту з адреси країни, яка заблокована нашою
   політикою безпеки", Error 15, HTTP 403) is an outright refusal by IP country.
   Since the evening of 2026-12-29 GitHub's US runners get it. Probed 2026-12-30
   from two runners on dtek-krem: identical with cached cookies, clean cookies and
   an unmodified Chrome, so neither cookies nor stealth matter.
   `looksLikeCountryBlock` → `WAF_BLOCKED`, `retryable=false`, immediately. DTEK
   data returns only if DTEK lifts the block or requests come from Ukraine, hence:

**Routes** (`core/rotation.js`, `core/proxy.js`). Adapters with `rotate: true` (all
DTEK sites and ztoe) are read by one route per run; the order and the exceptions are
described in the code. A source becomes `ok: false` only after `SOURCE_MISSES` failed
runs in a row, because a direct read of DTEK is expected to fail.
- **This repo, its logs and data are public.** GitHub masks only a secret's whole
  value, so `hideSecret` registers every part (host, its resolved IPs, login,
  password, raw and encoded) with the runner's `::add-mask::` and with `redact`, which
  the logger and `status.message` go through. Node puts the IP into messages like
  ECONNREFUSED: log `err.code`, never `err.message`, for anything near the proxy.
  Never publish page HTML either: Imperva's block page prints the visitor's IP. No
  traces, HAR or screenshots as artifacts, no `pull_request_target`.
- The README only says that proxies are used: the owner wants no scheme, order or
  kind of proxies described in the docs. Keep it that way here too.
- Secrets hold `http://login:password@host:port` URLs with special characters
  percent-encoded; only HTTP proxies with CONNECT.
- Chromium talks to a forwarder on 127.0.0.1 that adds the credentials (some proxies
  hang up instead of answering 407, and Chromium then reports
  ERR_CONNECTION_CLOSED) and tunnels only the source's own host.
- Through a proxy the sites' own scripts are blocked (`PROXY_SKIP_SCRIPTS`): the
  schedule is inline in the HTML, and a read drops from ~0.6 to ~0.2 MB. Imperva's
  scripts must pass. Checked live on all DTEK sites on 2027-01-01.
- The state lives in the Actions cache (`.cache/rotation.json`), not on `data`, where
  it would cost a commit per run.

**Run time budget.** The CI job is killed at 30 min and publishing is its last
step, so an over-long run loses *every* source. From 2026-12-29 20:05 (Kyiv) three
blocked DTEK sources × 3 attempts × 3 min did just that for 18 h. `runPipeline` now
passes `retryUntil` (start + `COLLECT_RETRY_BUDGET_MS`, 8 min) to `fetchWithRetry`;
after it each remaining source gets a single attempt.

## yasno source — confirmed facts (`yasno-kyiv`, `yasno-dnipro`)

- Public JSON, no auth, no anti-bot, and it answers GitHub's US runners while the
  DTEK sites refuse them:
  `https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/<r>/dsos/<d>/planned-outages`
  — Kyiv `25/902` (60 queues), Dnipro ДнЕМ `3/301` (18), Dnipro ЦЕК `3/303` (12).
- `{ "1.1": { today, tomorrow, updatedOn } }`; a day is `{ date, status, slots }`, a
  slot `{ start, end, type }` in minutes from Kyiv midnight. Types: `NotPlanned`,
  `Definite` → off/planned, `Possible` → possible. Statuses: `ScheduleApplies`,
  `WaitingForSchedule` (no slots), `EmergencyShutdowns` (schedule not in force, slots
  may be empty).
- **Emergency day** = everything outside the planned slots is `possible`/`emergency`,
  so an empty day never reads as "power is on". The shape of an emergency response is
  taken from chaichuk/UA-power-outages-monitor, not seen live yet: on the next
  emergency check the `yasno fetched {today: [...]}` log line and the data.
- Separate files next to `dtek-kem`/`dtek-dnem` (owner's choice): the two differ too
  much to swap one for the other. YASNO has no weekly `preset`, no preset-only groups
  (`1.2`…`6.2`) and no banner, and on 2027-01-01 it had no tomorrow for Kyiv while the
  DTEK site did. Today's outages were the same. But for ЦЕК queues the DTEK site has
  only the template, YASNO has the real schedule.
- ЦЕК queue `n.m` is published as `100n.m`, the label the DTEK site uses ("ЦЕК n.m").
- For a few hours on 2027-01-01 `dtek-kem.json`/`dtek-dnem.json` held YASNO data.

## ztoe source — confirmed facts (Житомиробленерго)

- The site is sometimes simply **unreachable** from GitHub runners
  (`net::ERR_CONNECTION_TIMED_OUT`, seen for hours on 2026-11-03). `toCollectError`
  maps `net::ERR_*` connection errors to `TIMEOUT` (they used to show up as a
  misleading `parse_error`).

- URL `https://www.ztoe.com.ua/unhooking-search.php`. **No WAF**, plain
  server-rendered HTML in **windows-1251** (the browser decodes it; a raw
  `fetch`/`curl` needs iconv). A browser is not strictly required but we reuse the
  shared session anyway.
- Per published date there is one `<table>` headed by `<b>DD.MM.YYYY</b>`. Each
  queue 1.1..6.2 is a `<tr>` (`pidcherga_id=N` → `<b>1.1</b>`) with exactly **48
  half-hour cells** styled `background:#RRGGBB`. **Red = off** (detected by RGB:
  `r>200 && g<80 && b<80`, covers `#ff0000`/`#ff3333`), white = on.
- `parse.js` collapses the 48 half-hours into 24 DisconSchedule hour codes
  (`no`/`first`/`second`/`yes`) and emits them under `fact.data[<kyiv-midnight
  unix>][GPV1.1]`, so the **DTEK `normalize.js` is reused verbatim**. No weekly
  `preset` exists; `preset.data` is left empty and `sch_names` are synthesized
  ("Черга 1.1"). Update label parsed from "Дата оновлення інформації - HH:MM
  DD.MM.YYYY" → `sourceUpdatedAt` as "DD.MM.YYYY HH:MM". **Note:** ZTOE bumps this
  label every ~30 min even when the grid is unchanged, so change-detection must
  ignore it (see `reconcileDocument` below) — otherwise every poll spams an
  "оновлено" notification.
- **No-outage state:** when Ukrenergo has not ordered any GPV, ZTOE drops the
  schedule table entirely and shows a "...графіків погодинних відключень... не
  надходило" message. That is a *legitimately empty* schedule (status ok, 0
  groups), NOT a failure — `ztoe.js` detects it and returns an empty snapshot;
  only a genuinely broken page is NO_DATA.
- Modeled on two existing parsers (yaroslav2901/ZTOE_PARSER, IfRiTLove/ztoe-parser);
  code here is original. **Verified end-to-end in CI** both with no outages (ok, 0
  groups) and with a live schedule (ok, 12 groups).

## mykolaiv source — confirmed facts (Миколаївобленерго)

- Clean public JSON API at `https://off.energy.mk.ua`, **no anti-bot / no browser
  needed** (plain `fetch`; the adapter ignores the `page`). Three endpoints joined:
  `/api/outage-queue/by-type/3` (12 sub-queues `id`→`name` "1.1".."6.2"),
  `/api/schedule/time-series` (48 half-hour slots `id`→`start`/`end`; last `end` is
  "00:00:00" = 24:00), `/api/v2/schedule/active` (`[{from,to,series:[{time_series_id,
  outage_queue_id,type}]}]`). `from` is a UTC instant = 00:00 Kyiv of that day.
- `type`: **OFF** → off/planned, **PROBABLY_OFF** → possible; anything else (e.g. ON)
  → no interval. `sourceUpdatedAt` = latest `series[].updated_at` as Kyiv "DD.MM.YYYY HH:mm".
- Raw is stored as `{preset:{queues,slots}, fact:{active}}` so `buildSuccessDocument`
  keeps the snapshot. **Verified end-to-end against the live API** (queues + real
  intervals) — this source, unlike the browser ones, is testable from the sandbox.

## cherkasy source — confirmed facts (Черкасиобленерго)

- News API of the operator's site, no anti-bot, answers GitHub's US runners, no proxy:
  `https://www.cherkasyoblenergo.com/api/v1/posts/main?lang=uk&limit=50` (all news,
  newest first, `{title, slug, publishedAt}`) and `/posts/<slug>?lang=uk` (`content`
  HTML). `publishedAt` is Kyiv time without an offset. Titles have no year.
- One post per edition of a day: "Графік погодинних відключень (ГПВ) на 2 січня", then
  "Оновлено графік …". Up to 8 editions a day. Posts with "(ГОП)" are limits for
  industry, not the schedule.
- A queue missing from the list has no outages. An update during the day also leaves
  out hours already passed, so `layEditions` keeps them from the earlier editions.
- **Strict on purpose**: a person types the text. A row, a header or a
  title that does not read completely is `parse_error`, never "no outages". An
  unfamiliar schedule title fails the source until a readable edition follows it.
- Two lists in one post (17–24.11.2026: the region, then the Uman area) → only the
  regional one is published. Emergency cut-offs (ГАВ) come as separate posts with no
  hours and no post about their end, so they are not reflected.
- `sourceUpdatedAt` = newest schedule post for *any* day, so that it does not move back
  at midnight and set off an "оновлено" message.
- Checked by replaying the site's archive, 11.11.2026–01.01.2027: no failures, and the
  hours matched a separate plain reading of the posts.

## lviv, ivano-frankivsk, rivne — confirmed facts

Common to these and cherkasy (`core/ranges.js`): no browser, no proxy, all three answer
GitHub's US runners. **Nothing published → `groups: []` with status ok**; published → all
12 queues, an empty `intervals` = no outages announced. Never turn one into the other.
Anything that does not read completely is `parse_error`.

- **lviv**: `https://api.loe.lviv.ua/api/menu_items/238` ("Today") and `/256`
  ("Tomorrow"), ~1 KB each; `/api/menus?type=photo-grafic` has the same plus the archive
  (2.7 MB). `rawHtml` is generated text, `""` = not published. The day is taken from the
  text, not from the item. Cloudflare caches answers for up to 2 h (`s-maxage=7200`),
  hence `?_=` changing every 5 min; quick series of requests get 429. Editions keep the
  passed hours. Replayed the archive: 747 of 748 editions up to 23.12.2026 read, no
  differences; the odd one is an item for 12.08.2024 with "00:00–00:00" repeated.
- **ivano-frankivsk**: `https://be-svitlo.oe.if.ua/schedule-by-queue?queue=1.1`, one
  request per queue; `[]` for 1.1 = nothing published, the other 11 are not asked.
  A new edition can come out between the requests, so their stamps must match.
  Replayed 274 raw answers kept in samokisha/outage-data-if (17.10–23.12.2026): no
  differences.
- **rivne**: table in `#fetched-data-container` of `https://www.roe.vsei.ua/disconnections`.
  "Очікується" in all cells = not published. "Оновлено" ticks every 30 min.
  After midnight the table can keep only yesterday's "Очікується" row (00:00–02:00 on
  02.01.2027): also "not published", not an error. Anything older, or yesterday with
  hours and no newer row, stays `parse_error`.
  **Not yet seen with real hours**: on the first published day compare the file with the
  page. An empty cell in a published row is an error for now (it may mean "no outages").

## Other regions surveyed (2026-07) — not implemented

Searched for ready sources per region (see also Baskerville42/outage-data-ua, which
covers only DTEK dnipro/kyiv/kyiv-region/odesa — all already here):

- **Chernihiv** — `interruptions.energy.cn.ua` JSON API behind **Cloudflare Turnstile**
  (`{"error":"No captcha"}`); deferred (details below).
- **Vinnytsia (VOE)** — `voe.com.ua` is **Cloudflare-challenged** (HTTP 403 + captcha).
- **Chernivtsi** — denysdovhan/chernivtsi-outages publishes JSON but is **stale**
  (last data 2023).
- **DTEK Donetsk** (`dtek-dem`) — tried and **removed**. It clears Incapsula and
  returns 12 groups, but its `sourceUpdatedAt` is frozen at **16.12.2024**: it serves
  a stale weekly `preset` from Dec 2024 that we'd expand onto today's dates (fake
  "current" schedules). Worse than absent — do not re-add unless it starts publishing
  live data.

## chernihiv (Чернігівобленерго) — DEFERRED, not implemented

Investigated and intentionally **not added** (owner's call, 2026-06). Notes kept so
the research isn't lost if it's revisited:

- Source is the JSON API `POST https://interruptions.energy.cn.ua/api/info_schedule_part`
  body `{"queue":"1/1","curr_dt":"YYYY-MM-DD"}`, queues "1/1".."6/2"; response
  `{aData:[{time_from,time_to,queue:<state 1=on/2=swap/3=off>}], aState}`.
- **Blocker:** the API is gated by **Cloudflare Turnstile** — any call without a
  valid token returns `HTTP 400 {"error":"No captcha"}` (CI-confirmed; page loads
  `challenges.cloudflare.com/turnstile/v0/api.js`). The host also serves an
  incomplete TLS chain (needs a real browser / AIA). Beating Turnstile from
  headless CI is fragile; alternatives are also protected (energy-ua.info →
  Cloudflare, cn.e-svitlo.com.ua → login). Revisit only if an unprotected source
  appears or the owner asks.

## Output schema (normalized)

`data/<source>.json`: `{ schemaVersion, source{id,name,region,url}, updatedAt,
status{ok,code,message,contentHash,sourceUpdatedAt}, notice, groups[], schedules{label ->
{group,subgroup,name,intervals[]}}, raw{preset,fact} }`.
Interval: `{ start, end, kind: off|possible, type: planned|possible|emergency|
stabilization, origin: preset|fact }`, times ISO 8601 with Kyiv offset.

Normalization (`normalize.js`): expand `preset` over a rolling `HORIZON_DAYS`
(7) of concrete dates; `fact` overrides `preset` for the dates it covers; merge
adjacent same kind+type intervals; `yes`/unknown produce no interval.

### `notice` — DTEK "Увага" banner

`notice: { text, fetchedAt } | null` (top level; same `SCHEMA_VERSION`). Consumer:
the svitlo-pm bot (`parseOutagesData`/`bannerOf`), as a fallback to its own
A-Parser read, to tell whether announced emergency outages in Kyiv region are in
force (Ukrenergo's app, its previous safeguard, died 2026-12-01). The bot trusts
the banner only if `fetchedAt` is ≤30 min old and rejects stamps >5 min in the
future, and takes the fresher of its two sources.

- Read by `readNotice` (`sources/dtek/adapter.js`) from the page already loaded —
  no extra request: live DOM `innerHTML` of `.m-attention__text`, or the same
  blocks cut from the inline HTML on the fallback path. Both go through
  `noticeText` (`sources/dtek/notice.js`): `<br>`/`</p>`/`</div>` → `\n`, source
  whitespace collapsed, tags stripped, entities decoded (bad codes → U+FFFD),
  empty blocks dropped, duplicates once, `\n\n` between blocks, ≤4000 chars.
  Same page ⇒ byte-identical text.
- `text: ""` = page read, no banner. `null` = a source without one, page unreadable, or never
  read yet. Only the DTEK sites have it.
- **Never a change.** `persistDocument` takes `changed` from `reconcileDocument`
  (which ignores `notice`), then `applyNotice` puts the picked notice on top. So a
  banner change rewrites the file but gives no notification, no log entry, no
  `updatedAt`/`contentHash` bump (`computeHash` doesn't see it).
- **Commit volume.** Stamping `fetchedAt` every ~5-min run would make every run a
  commit (~270/day vs ~60 now — log.jsonl does NOT commit every run). `pickNotice`
  keeps the previous notice while the text is the same and its stamp is younger
  than `NOTICE_REFRESH_MS` (default 10 min; a DTEK site is read about every 15) — still honest, the text was read
  then — so it costs ~4 extra commits/hour and the stamp stays well under the
  bot's 30 min. New text is published at once with its own stamp.
- Failed run (`buildFailureDocument`): previous `notice` with its old `fetchedAt`.

## Publishing model

- A failed read leaves the document as it is; after `SOURCE_MISSES` in a row, keep
  previous `groups/schedules/raw` and update only `status` + `updatedAt`
  (`buildFailureDocument`). Never publish emptiness.
- **No-churn**: `reconcileDocument` keeps the previous file when the *meaningful
  view* — `groups`, `schedules` and `status.ok`/`code` — is unchanged, so the
  upstream "оновлено" stamp (`status.sourceUpdatedAt`), `updatedAt` and the raw
  snapshot are all ignored for change-detection (critical for ztoe, which ticks
  its stamp every ~30 min). `reconcileIndex` ignores `generatedAt`. Per-source
  files (and `index.json`) only change on real change; `updatedAt` = last real
  change. A spurious change here = a spurious Telegram "оновлено" message.
- **Run log / commit volume**: `appendRunLog` writes to `data/log.jsonl` (capped
  `MAX_LOG_ENTRIES`=1000) only when `shouldLogRun` says the run has news —
  `changed` or non-ok — plus one heartbeat per hour. This used to log every run,
  which (together with the status badge below) produced **one commit per poll**:
  ~270 commits/day, of which measurements on the real log showed only **3.6%**
  carried any change or failure. Now ~30/day.
  Both writers must stay quiet for an uneventful run — silencing only one of
  them changes nothing, since a commit happens if *any* file differs. They are
  deliberately keyed to the **same hour boundary** (`shouldLogRun`'s hour bucket
  = the badge's `slice(0, 13)` stamp) so the hourly heartbeat and the badge tick
  in the same run and share one commit; keying the log to "an hour since the
  last entry" instead makes them drift apart and costs ~50% more commits
  (measured: 51/day vs 33/day).
- Content hash (`computeHash`, `status.contentHash`) is over `groups+schedules+raw`
  and is informational only — it is NOT used for change-detection (it embeds raw
  upstream timestamps, so it ticks even when the schedule is identical; reconcile
  uses `meaningfulView` instead).
- **Badges**: `writeBadge` emits, per source, a Shields.io endpoint JSON
  (`data/badges/<id>.json`) **and** a self-rendered flat SVG
  (`data/badges/<id>.svg` via `renderBadgeSvg`); content is timestamp-free so
  those change only on real status/size changes. `writeOverallBadge` emits
  `data/badges/status.json` + `status.svg` ("оновлено" + run time + ok ratio)
  every run — but the run time is **rounded down to the hour** (`slice(0, 13)`),
  so the file only actually differs once an hour. At the original minute
  precision this badge alone forced a commit on every poll. The README embeds the **SVGs straight from
  raw.githubusercontent.com** — do not switch back to
  `img.shields.io/endpoint?url=raw...`: GitHub rate-limits Shields' shared
  fetch IPs, so those badges intermittently render "resource not found"
  even though the JSON is reachable (observed 2026-07).

## CI / Actions (collect.yml)

- Triggers: `schedule */5`, `workflow_dispatch`, and `push` to `main` (dev convenience,
  paths-filtered to src/workflow/package files).
- Steps: checkout → setup-node (Node 22; `engines` still allows ≥20) → `npm ci`
  → install Chromium + Xvfb → restore browser-state cache → add `data` worktree
  (orphan on first run) → `node src/index.js --out data-branch` → commit & push
  to `data` if `git` sees a diff.
- Actions are pinned at `checkout@v5` / `setup-node@v5` / `cache@v5` — every
  `@v4` ran on the deprecated Node 20 runtime. (The runner's warning lists only
  the actions it hasn't already re-pointed, so it named `cache@v4` only *after*
  the other two were bumped — don't read one clean warning as "the rest are
  fine". `cache@v6` exists too; v5 was the smaller step.)
- **Gotcha (push):** GitHub sometimes rejects the publish push with
  `remote: Internal Server Error` (seen 2026-09-09 23:08) — collection had
  succeeded, only the push died, and that failed the whole run and threw away
  the data. The publish step retries 5× with backoff; before each retry it
  checks `git merge-base --is-ancestor HEAD origin/data`, because the server
  sometimes *applies* the push and still answers 500 — retrying blindly there
  would duplicate the commit. Both paths are covered by a local simulation
  (fake `git` wrapper), not just by reading the code.
- **Gotcha (network, data branch):** the runner sometimes can't reach
  github.com at all for a few minutes ("Failed to connect to github.com port
  443", seen 2026-12-18 19:59–20:05 and 2026-12-19 05:14–05:32). The prepare
  step used to treat *any* `git ls-remote` failure as "no `data` branch yet",
  so one run built a fresh orphan branch, sent a bogus "all sources updated"
  Telegram message (nothing to compare against) and then failed every push
  (add/add rebase conflicts, non-fast-forward). Now only exit code 2 (GitHub
  answered, branch absent) starts an orphan; other codes are retried 5× with
  backoff and then fail the run. Never fall back to the orphan path on errors.
- **Gotcha (apt):** `playwright install --with-deps` shells out to `apt-get
  update`, so ANY broken apt source on the runner kills the whole run before
  collection starts (job fails in ~20 s, "Failed to install browsers … exited
  with code: 100"). Seen 2026-09-09: the runner image's Google Chrome repo
  served a `Packages.gz` whose hash didn't match its `Release` file (**Hash Sum
  mismatch**) for ~40 min, failing every run. The install step therefore
  deletes `/etc/apt/sources.list.d/google-chrome*` (we don't use it) and retries
  `apt-get update` 3× before installing. If a *different* third-party repo ever
  breaks the same way, drop that one too rather than pinning Playwright.
- **Gotcha (apt, 2026-11-11):** for ~2 h the runners couldn't resolve the Ubuntu
  mirrors (`Temporary failure resolving 'azure.archive.ubuntu.com'`). `--with-deps`
  hung ~15 min per run on 9 optional fonts and failed; with `concurrency: collect`
  the queued dispatches were cancelled meanwhile, so no data at all. The runner
  image already has Xvfb and every Chromium lib, so the step now runs plain
  `npx playwright install chromium` (Playwright CDN, no apt) and falls back to apt
  (`install-deps`, short timeouts) only if `ldd` shows a missing lib or `xvfb-run`
  is absent. Don't put `--with-deps` back.
- Publishes with the built-in `GITHUB_TOKEN` (`permissions: contents: write`).
  **No PAT needed** to push to `data` in this repo.
- `schedule`/`workflow_dispatch` only register from the **default branch**
  (now `main`). The cron is best-effort (can be delayed/skipped).
- **Gotcha:** GitHub (re)reads the cron only when `collect.yml` *changes on the
  default branch*. Switching the default branch in Settings does NOT re-register
  it — after such a switch, push a commit that touches `collect.yml` to main to
  activate the schedule. The `push` trigger is the reliable fallback meanwhile.

## Notifications (notify.js)

Optional Telegram alerts, env-gated and best-effort (never throw). `buildNotifications`
(pure) maps per-source events to messages: data change on a healthy source → silent;
ok→fail and fail→ok transitions → loud; otherwise nothing (no spam while broken).
`ok:false` itself needs `SOURCE_MISSES` failed runs in a row, so single misses (ztoe had
~40 a day) are not announced. Updates of a `yasno-*` source are announced only while its
`sameAs` DTEK source is down. A proxy lost for `PROXY_MISSES` of its turns, or back, is
a message of its own.
A failure is announced only on the ok→fail edge (`prevOk !== false`); while the
source stays broken across consecutive runs it is silent, and recovery (first
fail→ok) is always announced — `prevOk` is the previously *published* doc, which
holds `ok:false` for the whole outage. Silent update messages carry a short diff
from `summarizeChange(previous, doc)` (changed/added/removed queues + net off-hours).
Pipeline computes events via `eventOf(doc, previous, changed)` (prevOk from the
previously published doc). **Horizon-rollover guard:** the preset sources (all
DTEK) expand a weekly template over a rolling 7-day horizon, so at **midnight** the
schedule re-dates and `changed` is true even though the operator published nothing.
`eventOf` sets `sourceUpdatedChanged` (did `status.sourceUpdatedAt` move?), and a
silent update is sent only when it is not `false` — so the daily rollover no longer
spams "оновлено". Correspondingly `reconcileDocument` publishes the fresh dates but
keeps the previous `updatedAt` on such a re-date. Credentials: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`,
optional `TELEGRAM_THREAD_ID` (forum-group topic → `message_thread_id`). GitHub
secrets; never committed. Absent creds ⇒ no-op.

## Schedule / triggering

The only trigger is `workflow_dispatch`. GitHub cron and the push trigger were
removed (cron is throttled for low-traffic repos; GitHub guarantees no interval).
Runs are started by an **external scheduler** — the owner runs a systemd timer on
their Ubuntu box that POSTs to
`/repos/<owner>/outages-data/actions/workflows/collect.yml/dispatches`
(`Authorization: Bearer <PAT>`, fine-grained, Actions: read+write; body
`{"ref":"main"}` → 204). No token-less trigger URL exists.

Overlap protection: workflow has `concurrency: collect` (no parallel runs, at
most one queued), and the server's dispatch script skips POST when a run is
already queued/in_progress (GET .../runs), so the effective interval is never
shorter than one collection (~3–4 min) regardless of the timer period.

Note for CI verification from here: with no push trigger, commits to main no
longer auto-run the workflow; the server's timer drives runs, or trigger one via
the workflow_dispatch API. (A PAT self-dispatch chain was tried and removed as
too fragile.) Reminder: workflow_dispatch must exist on the default branch.

## Environment knobs

`LOG_LEVEL` (debug|info|warn|error), `STORAGE_STATE_PATH` (persist cookies between
runs), `HEADFUL` (`1`/`true` → launch a real on-screen browser; CI sets it and wraps
the run in `xvfb-run` to clear Incapsula), `DTEK_DATA_TIMEOUT_MS` (default 60000),
`DTEK_NAV_TIMEOUT_MS` (45000), `DTEK_OVERLOAD_WAIT_MS` (300000), `NOTICE_REFRESH_MS`
(600000 — how long an unchanged DTEK banner keeps its `fetchedAt`),
`COLLECT_RETRY_BUDGET_MS` (480000 — no retries start later than this into a run), `CHROMIUM_EXECUTABLE` (override Chromium path — used
for local sandboxes).
`ROTATION_STATE_PATH` (state between runs, see `core/rotation.js`), `YASNO_TIMEOUT_MS` (20000).
Secrets (CI): `DTEK_PROXY`, `DTEK_PROXY_SPARE`, `DTEK_PROXY_SPARE_PORTS` (optional, see
above), `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, optional `TELEGRAM_THREAD_ID`.
External scheduler holds its own PAT (not a repo secret).

## Run & verify

```bash
npm ci && npx playwright install --with-deps chromium
node src/index.js                 # all sources -> ./data
node src/index.js --source dtek-krem --out ./out
npm test                          # unit tests, no browser required
```

Live verification is via Actions: trigger a run (push to main or workflow_dispatch),
then read job logs and inspect the `data` branch (`git show origin/data:dtek-krem.json`).

## Adding a source

1. New adapter exposing `{ id, displayName, region, url, fetch(page), parse(raw) }`
   (see `sources/dtek/adapter.js`; for another DTEK region just call
   `createDtekAdapter({...})` like `dtek-krem.js`).
2. Register it in `sources/registry.js`. Pipeline/publish/CI need no changes.

## Sandbox gotchas (this dev environment)

- Headless Chromium cannot egress through the agent proxy here (ERR_CONNECTION_CLOSED
  on any HTTPS), so live fetches must be verified in GitHub Actions, not locally.
  `curl` works through the proxy (use it to inspect the Incapsula stub).
- The npm `playwright` may want a newer Chromium revision than the preinstalled one;
  set `CHROMIUM_EXECUTABLE=/opt/pw-browsers/chromium-1194/chrome-linux/chrome` to
  launch the bundled browser locally.
- The GitHub MCP integration token can read Actions but **cannot** dispatch
  workflows (403) or change repo settings; that's why `push` triggers runs and the
  default-branch switch was done by the user.
- `import { chromium } from 'playwright'` is ESM-incompatible with the global CJS
  build; in throwaway scripts use `import pkg from '.../playwright/index.js'`.

## Conventions

Plain JS, ESM (`"type":"module"`), Node ≥20, no TypeScript. No external deps beyond
Playwright; tests use the built-in `node:test`. Keep the solution original — do not
copy naming or code from third-party DTEK scrapers.

## Workflow

- **Branch:** work directly on `main` for this repo. No feature branches —
  commit and push changes straight to `main`.
- **Language:** always communicate with the user in Ukrainian (українською).
