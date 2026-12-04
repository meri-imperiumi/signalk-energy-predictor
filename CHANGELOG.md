# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.14.2] - 2026-12-05

### Fixed
- **Wind/hydro charging is no longer double-counted into calculated DC house loads, opt-in via the new House Load Includes Charging setting** (`plugin/schema.js`, `plugin/index.js`, `plugin/prediction.js`, `plugin/history-backfill.js`, issue #12): the load-profile learner reconstructs gross DC consumption as house-load reading + uncounted charging, on the assumption that the reading has the Venus `dcPower` semantics (shunt + solar, wind/hydro not added back). A boat whose House Load Path is instead a calculated DC load that already accounts for all charging sources — such as DCSystemAggregator output — was therefore learned high by exactly the wind/hydro output: a calculated 60 W load with 40 W of wind generation entered the bins as 100 W, and history backfill inflated its replayed samples the same way. The new `houseLoadIncludesCharging` setting (boolean, default `false` for compatibility) tells the plugin the House Load Paths are already gross: live learning's `uncountedChargingW()` then returns 0 and history replay adds back no charging-source paths, so the calculated DC load is learned as-is. The setting description tells the user to rebuild the load profile after changing it. Regression tests parametrize the full `populateFromHistory` flow and the live `updateLoadProfile` path over the unset/false/true values, asserting the learned bin DC EMA in each.
- **A load-profile bin seeded at 0 W can no longer lock there, and already-stuck bins recover on load** (`plugin/prediction.js`, issue #10): a cycle in which no House Load Path held a number but an AC Power Path did (the state of the first cycles after every plugin start, before the plugin computing the house load publishes, and of any moment the path is briefly withdrawn) was still recorded as a sample with a 0 W DC load — defeating the function's own documented "no DC sample" rule — and the first sample seeds a bin's EMA unconditionally. The spike gate then rejected every later sample above `outlierFactor × ~0 W`, i.e. every real reading, while ungated near-zero start-up samples still counted sample days, so the bin matured at ~0 W of house load and the forecast used that for the phase. Three changes: `updateLoadProfile()` now records a sample only when a DC house-load reading exists, whatever the AC paths read; the EMA band in `shouldGate()` applies only to bins trusted for predictions (at least `minDaysPerBin` distinct sample days, the same gate `getLoad()` applies) so young bins converge ungated on real samples before the band engages; and loading a profile drops bins whose total EMA is below 1 W together with their sample days, so installations already carrying a stuck bin (day and night at 0 W in the reported `load-profile.json`) start over on them without deleting the file by hand — the next save persists the cleaned profile and healthy bins (the reported dusk at 141 W and dawn at 149 W) are untouched.

### Added
- **The webapp hides wind and hydro tiles and series of unconfigured generator types** (`plugin/api.js`, `public/ep-app.js`, `public/ep-headline-figures.js`, `public/ep-timeline-chart.js`, issue #9): the Wind yield and Hydro yield headline figures and the wind/hydro actual + predicted series (day view) and bars (week/month view) rendered unconditionally, so a solar-only boat carried two always-zero tiles and four dead chart entries. `/api/vessel` now returns `generatorTypes` alongside the timezone offset — the types of enabled `mechanicalGenerators` entries — and the app pushes the list into the figures and the chart, which drop everything tagged with an unconfigured type (legend, plot, tooltip and bars alike). The filtering is configuration-based, not data-based: a freshly configured generator shows its tiles and series immediately, and a stale or broken power path never hides a configured one. Solar needs no entry (every boat is assumed to have it), and the measured wind speed series (`windKn`) stays — it is environment data, not generator output. When the vessel meta fetch fails, everything renders as before (the always-show fallback); a generator added or removed in the plugin config appears or disappears with the next prediction cycle.

## [0.14.1] - 2026-10-19

### Fixed
- **The House Load Paths setting now reaches the prediction engine's live load profile** (`plugin/index.js`, issue #8): the setting added in 0.14.0 reached the sample recorder, the delta subscription and engine detection, but the `PredictionEngine` constructor call omitted it, so the engine fell back to the default `electrical.venus.dcPower` and boats without a Venus device kept recording an empty DC side of the load profile while the configured AC paths worked. The configured paths are now passed alongside `acPowerPaths`, and a regression test starts the plugin with a non-default `houseLoadPaths` and asserts the engine receives it.

## [0.14.0] - 2026-10-19

### Added
- **The house DC load path is configurable, and recorded house load includes the AC paths** (`plugin/schema.js`, `plugin/prediction.js`, `plugin/index.js`, `plugin/history-backfill.js`, issue #7): house consumption was read from one hard-coded path, `electrical.venus.dcPower`, so installations without a Victron Venus device saw zero house load everywhere — the load profile, `forecast.consumption`, `net`, `timeToFull`/`timeToEmpty`, and the webapp Consumption card. A new `houseLoadPaths` setting (array, summed, like `acPowerPaths`) defaults to `electrical.venus.dcPower` so Venus installations are unchanged; every DC house load reader switches to it (live load profile, recorder, engine-detection shunt-signature fallback, history backfill), and the setting description states the expected meaning: Venus `dcPower` semantics (net battery shunt plus directly-fed solar, i.e. `/Dc/System/Power`) — DC loads excluding inverter draw, which belongs in `acPowerPaths`. The recorder's `houseLoadW` — live and backfilled alike — is now the sum of the DC house load paths and `acPowerPaths`, the same total the load profile learns from, so recorded consumption no longer omits inverter loads; already-recorded samples keep their values.

### Changed
- **The record store writes ~3× less to disk and no longer stalls the server on WAL checkpoint dumps** (`plugin/storage.js`; found by a production file-activity profile that caught 4.3 MB written in 134 s during normal operation): every prediction cycle upserted ~48 forecast point rows into two secondary indexes on `forecast_points` whose ts-first and hour-first orderings scatter the inserts across ~50 leaf pages per index — measured at equilibrium (90-day retention, 15-min cycles, 5-min samples) as 30.9 MB/day of writes, with the WAL silently accumulating until SQLite's default 1000-page auto-checkpoint copied the whole backlog into the db in one synchronous event-loop pass every few hours (a multi-second I/O stall candidate on the boat's SD card). The indexes are gone: their reads are served by bounded `(cycle_ts, h)` PK-range scans instead — the winners aggregation (`getHourlyWinners`, `summaryTotals`) now bounds its per-chunk `GROUP BY` by cycle timestamp (`[chunkStart − horizon, chunkEnd + 1h]`, horizon from the schema's 168 h maximum), and the dead `getForecastPoints`/`pointsPage` ts-windowed read (no production caller, tests only) was removed in favor of `getPointsByCycle`/`pointsForCycles`. `wal_autocheckpoint` drops to 200 pages (with `journal_size_limit` 1 MB) so any checkpoint copy stays ≤ ~800 kB. Equilibrium after the change: 9.7 MB/day, worst single write 272 kB, WAL capped at ~0.9 MB; the winners read costs ~3× more SQL per window (month view 21 → 59 ms total, spread over the yielding 12 h chunks) with identical results. Existing stores drop the two indexes on open().

## [0.13.0] - 2026-10-18

### Fixed
- **Wind and hydro stowage detection now waits for sustained zero-output evidence** (`plugin/deploy-state.js`, `plugin/index.js`, `plugin/history-backfill.js`): 0 W with the wind (or boat speed) clearly above the generator's cut-in confirmed stowage on a single 5-minute window — fast enough to mis-read a deployed Superwind whose regulator was throttling it, or one sitting still through lulls between gusts. Stowage now confirms only after `STOW_EVIDENCE_MIN_MS` (30 min) of consecutive 5-minute-granularity samples at exactly 0 W with conditions at or above the stow-confirm threshold (`sustainedStowEvidenceMs()`), evaluated identically in the live cycle, the sample recorder and both history-backfill passes; deployment still confirms immediately from any positive output. A gap larger than `STOW_EVIDENCE_GAP_MS` (15 min — recording outages, plugin restarts) restarts the evidence count instead of pretending the zero persisted through it. The live cycle's inline wind/hydro stow branches are gone — all deployable generators now go through the shared `detectGeneratorState()` (the same consolidation the solar arrays got earlier).
- **A deployed generator throttled by a full battery no longer reads as stowed** (`plugin/deploy-state.js`, `plugin/schema.js`): the Superwind's regulator brakes the turbine when the house battery reaches absorption voltage, so the charger reports 0 W for hours while the unit is up and spinning — the 18 Oct 2026 evening read deployed 12:36, false-stowed 13:12, deployed again 15:05, all with the battery parked at 98% SoC. New per-generator `regulationSoC` config (0.5–1, off by default): at or above it, zero output is uninformative — no stow evidence accrues and the last known state is held. Set it to ~0.95 for the Superwind (the house SoC path already feeds the guard). Wind `startupSpeedKnots` of 5 understated the real cut-in: with the configured value raised to 10 the stow-confirm threshold becomes 15 kn, matching the observed spin-up behaviour.
- **Webapp keeps working across plugin configuration saves** (`plugin/api.js`, `plugin/index.js`): Signal K calls `registerWithRouter()` once, when the plugin module is registered — a configuration save stops the plugin (closing the SQLite record store) and starts a fresh one, but never re-registers the routes. The API closures held the first-ever store object, so after the first config edit every endpoint answered `RecordStore is not open (call open() first)` with a 500 until the whole server was restarted (the NDJSON-era API read files per request, so this only surfaced with the SQLite store). Routes now resolve the store per request through a `getStore()` getter, and a regression test simulates the config-save restart (close one store, open a fresh one, assert the routes serve the new instance).
- **Polar day/night flags now use the sunrise horizon convention** (`plugin/solar.js`, issue #6): the no-crossing branch of `sunTimes()` classified polar day versus night from the Sun's refracted centre altitude at upper transit plus a fixed 0.27° solar-semidiameter offset — an approximation that disagrees with the horizon `sunEvents()` actually solves against. In the reported case (70.55°N, 2024-11-22), transit altitude of about −0.22° passed the `+0.27°` test and polar night was reported as `alwaysUp` although the Sun never clears the horizon. The classification now uses Almanac's `sunIsUp()`, which applies the same upper-limb horizon convention as the rise/set events; the semidiameter constant is gone and `@openwaters/almanac` is bumped from `^0.8.0` to `^0.10.0`. Irradiance and panel-yield calculations are untouched and keep using altitude. Note: Almanac 0.10.0 also began validating `longitudeDeg` to [−180, 180] and raising `RangeError` outside it; the plugin consumes Signal K positions, which are always normalized, but test helpers that derived longitudes past −180° now wrap them by 360° (which does not change the sun's position at an instant). A boundary case at 70.55°N joins the Svalbard day/night tests in `tests/solar.test.js`.

## [0.12.3] - 2026-10-12

## [0.12.2] - 2026-10-12

### Added
- **Climatology tier for the clear-sky fallback** (`plugin/climatology.js`, `plugin/ingestion.js`): the fallback floor no longer assumes 0 % cloud everywhere — a systematically optimistic assumption exactly in the situations where prediction matters most (mid-passage, no uplink). NASA POWER's monthly climatology (~1° grid, 1981–present, no API key, US-government public domain) supplies the regional all-sky/clear-sky ratio `Kc(month, cell)`: once a ~1° cell is fetched, its 12 ratio values scale the clear-sky curve into a *typical* expectation for the region and month, fully offline. A new tier 4 (Climatology) sits between Logbook and Clear Sky: real forecast > logbook persistence > typical regional cloudiness > pure clear sky. Cells never expire (climatology is static); the fetch rides the existing uplink-aware cadence, is skipped on metered uplinks (same WAN-download policy as tier 1), and every failure degrades softly to pure clear sky. The learning cycle's `getCurrentGHI` floor and the history-backfill's cached weather inherit the scaling, so learned efficiency stays honest at low sun in known regions.
- **Neighbor-interpolated efficiency fallback** (`plugin/learning.js`): an unlearned azimuth×elevation bin no longer falls back to the flat 0.7 default — learned bins within a search radius (elevation-weighted distance metric, azimuth wrapped across ±180°) vote with inverse-distance weights, so thin bins (new season, new latitude, passage hours) get the best local estimate instead of a global guess. The same lookup seeds the EMA in `SolarMatrix.update()`, so new bins start converged to their neighborhood; the sailing matrix inherits the behavior through its existing anchored fallback. Learned exact bins are untouched — read-path only, no matrix migration. Constants (`ELEVATION_WEIGHT`, `MAX_NEIGHBOR_RADIUS`) are module-level and tunable against recorded data.

### Changed
- **Astronomy engine replaced: `suncalc` → `@openwaters/almanac`** (`plugin/solar.js`, `plugin/prediction.js`): all solar geometry — sun position, sunrise/sunset searches, and load-profile sun phases — now runs on `@openwaters/almanac` (MIT, algorithms from Astronomy Engine) instead of `suncalc`. Event times shift by seconds (Almanac uses the Sun's true semidiameter and solves each event from its instantaneous position, versus SunCalc's fixed −0.833° solved at noon), and missing events now come back as `null` instead of invalid dates. New `sunTimes(date, lat, lng)` returns the solar day's `{ sunrise, sunset, alwaysUp, alwaysDown }` (the shape SunCalc's `getTimes` supplied); next/last sunrise and sunset now search an explicit ±48 h window instead of walking civil days. One behavior fix rides along: `getSunPhase` in polar conditions now distinguishes polar day (DAY) from polar night (NIGHT) via the noon altitude, where SunCalc's NaN times silently classified both as NIGHT. Because Almanac is ESM-only and is loaded via `require(esm)`, the Node engine requirement rises from `>=22.5.0` to `>=22.12.0`. The supported date interval is 1950–2100; out-of-range or invalid dates degrade to NaN positions and null events, matching the old failure modes.
- **Clear Sky demoted to tier 5** (`plugin/ingestion.js`, `plugin/weather-cache.js`): the fallback ladder is now 5 tiers with Climatology inserted as tier 4. Weather-cache day files carry a `schemaVersion` marker; legacy unversioned files (bare hours array) are re-tagged on read so old tier-4 Clear Sky points cannot masquerade as Climatology quality — merge behavior keeps even unmigrated caches correct, and same-tier writes refresh them. Source labels gain "Climatology Baseline"; tier-range gates (`>= LOGBOOK`) absorb the new tier unchanged.

## [0.12.1] - 2026-10-11

### Changed
- **A flapping uplink no longer records a full prediction cycle per recovery** (`plugin/index.js`): signalk-internet toggles `network.internet.state` offline↔online on every failed connectivity probe, and each offline→online edge triggered a full prediction cycle — ~500 cycles/day measured against six months of production data (median gap 82 s against the configured 15-min interval), each writing a full cycle record to the store, which is what kept the record store's WAL writing continuously even at anchor. An edge now triggers a cycle only when the last one is at least 10 minutes old; between edges the scheduled cycle and the 1 h online fetch cap cover the refresh.

### Fixed
- **Wind-protection learning recorded a burst of duplicate observations per throttle gate** (`plugin/index.js`): the learning pass is fired un-awaited on every wind-bearing delta and awaits the forecast fetch after the throttle check — so when the 5-minute gate opened, every invocation already in flight completed and learned, measured in production as 4–5 duplicate records per gate (~1,376 wind-protection records/day, 5× the intended volume) and 4–5 EMA updates on the same evidence. A synchronous in-flight claim now collapses concurrent invocations into one completed pass; failed attempts still do not consume the throttle slot.
- **A failed weather-cache write no longer leaks its temp file** (`plugin/weather-cache.js`): if anything failed between the temp file being created and the atomic rename (e.g. the parent directory disappearing mid-write), the `.tmp` file stayed behind; it is now unlinked on failure.

## [0.12.0] - 2026-10-11

### Changed
- **Webapp window endpoints no longer stall the event loop for 200–300 ms on large stores** (`plugin/api.js`, `plugin/storage.js`; found by profiling against six months of production data, 51k samples / 8.7k cycles): a month-view load fired all five endpoints concurrently and the synchronous work inside them concatenated into one long loop block — an `O(advisories × cycles)` day-dedup scan (~125 ms), ~150k `new Date(iso)` parses inside sort comparators and per-pass re-parsing (~57 ms), and windowed-read pages whose microtask continuations chain across concurrent readers into a single multi-hundred-ms block. Timestamps are now parsed once per record and sorted numerically, the per-local-day newest-cycle index is built in one `O(cycles)` pass, and all keyset-read page work (plus the deploy spans/action-point queries and the hourly-winner SQL chunks) runs through a shared queue that yields the loop with a 1 ms timer between pages, so no loop turn carries more than one page's work regardless of how many endpoints are in flight. Measured on the production store: concurrent month-view refresh worst event-loop stall 200–320 ms → ~50 ms, p95 → single-digit ms.
- **Per-cycle deploy-state seeding reads 6 h of samples instead of 48 h** (`plugin/index.js`): `getLastDeployStates()` loaded and JSON-parsed every sample from the last 48 hours (~576 records at the 5-min cadence) on every prediction cycle, then discarded everything older than the 6-hour freshness window; the plugin-start sticky-state seed loaded the same 48 hours to use just the newest sample. Both now use the store's existing newest-first `latestRecords()` read bounded by the freshness window, so the prediction cycle and startup do the same work with two orders of magnitude less parsing.
- **Windowed record reads stall the event loop in small chunks instead of 2000-row ones** (`plugin/storage.js`): the keyset-paginated SQLite reads parse each page in one synchronous batch, so the page size is the size of a single event-loop stall. The default keyset page drops from 2000 to 250 rows (now routed through the shared yielding queue above), with a regression test reading 600 records across multiple pages without loss or reordering.
- **Weather-cache day files are now written atomically** (`plugin/weather-cache.js`): `writeWeatherCache()` was the one remaining non-atomic write (plain `fs.writeFile`), so a power loss mid-write could truncate a day's cache — silently downgrading those hours to cache misses until the next fetch re-covered them. Writes now go through the same unique-temp-file + fsync + rename discipline as the matrix/load-profile/wind-protection saves.

### Added
- **`learning.maxSoc` setting** (`plugin/schema.js`, `plugin/learning.js`, `plugin/index.js`, `plugin/history-backfill.js`): the learning gate dropped every sample once the battery reached 80 % state of charge, which for LiFePO4 banks — whose controllers stay in bulk nearly to full — discards the best-learning hours of the season, live and in the history backfill alike. The threshold is now configurable (default 0.8, range 0.5–1; e.g. 0.98 suits a LiFePO4 bank).
- **`weather.meteredRefreshHours` setting** (`plugin/schema.js`, `plugin/ingestion.js`, `plugin/index.js`): on a metered (volume-billed) uplink the forecast FSM never downloaded Open-Meteo, reading only the Signal K Weather provider — so without a provider installed, a passage longer than the forecast horizon (default 48 h) ran out of real forecast although the uplink worked. With a value ≥ 1, tier 2 is still preferred but one direct Open-Meteo download (~2.6 kB measured) per the configured interval is allowed when the provider yields nothing. 0 (default) keeps the previous behaviour.

### Fixed
- **Solar arrays never learned when the Controller Mode Path publishes a bt-sensors-style Victron charge state** (`plugin/learning.js`, `plugin/index.js`, `plugin/history-backfill.js`): the learning gate compared the controller mode by strict equality against `bulk` / `mppt active`, and the raw Signal K value was fed in unnormalized — so `{ "code": 3, "message": "BULK" }` (as published by `bt-sensors-plugin-sk` for Victron SmartSolar controllers) or the plain string `BULK` dropped every sample and the array never learned, in live learning, recordings or offline backfill. Values are now normalized in one place (`normalizeControllerMode`: unwrap `{ value }`, take the `message` label or map the Victron numeric operation code, trim and lower-case) before the gate, the recorder and the backfill see them.

## [0.11.4] - 2026-10-08

### Changed
- **Periodic work runs far less often to stop the plugin from swamping small servers** (`plugin/index.js`, `plugin/schema.js`, `config.json`): the forecast recalculation cycle now defaults to every 60 minutes (was 15 — the forecast itself is hourly-resolution data, so the extra cycles were pure CPU burn), and learning-state persistence defaults to every 120 minutes (was 15 in `DEFAULT_CONFIG` despite the schema advertising 60 — the two now agree). Graceful shutdowns still save everything, so only a power loss can lose up to two hours of EMA learning, which re-learns quickly.

### Fixed
- **A corrupted learning-matrix file no longer crash-loops the whole Signal K server at startup** (`plugin/matrix.js`, `plugin/index.js`): matrix/load-profile/wind-protection JSON files were written non-atomically, so a power loss during a periodic save (every 15 minutes by default) could leave a truncated file, and the next plugin start then threw `Unexpected end of JSON input` out of `start()`, taking the server process down in a restart loop. Writes are now atomic (temp file + fsync + rename, uniquely named per write so overlapping saves can't interleave), startup reads tolerate invalid JSON by moving the unreadable file aside as `<name>.corrupt-<timestamp>` (kept for inspection) and starting fresh, and `initializeMatrices` catches load failures instead of propagating them. Explicit backup restores still surface errors.
- **Webapp no longer flashes back to "Loading…" right after the initial
  load** (`public/ep-app.js`): on open the app fetched the day window
  anchored on the browser timezone while `/api/vessel` was still in
  flight; when the vessel's ship's-time offset landed it re-anchored the
  selector and re-ran `refresh()`, which blanked the chart first — so
  today's data rendered for a moment and then went back to Loading for a
  second, near-identical fetch. The initial load now resolves the
  ship's-time offset first and fetches the window once with correct
  bounds (refreshing directly only when the offset did not apply), and
  `refresh()` keeps the already-rendered data on screen while re-fetching
  the same window (live prediction cycles, the stream replaying the
  current cycle after connect) instead of flashing Loading over it — a
  different window (mode switch, navigation, re-anchor) still blanks up
  front. A monotonic sequence guard also discards responses from
  superseded refreshes so a slow out-of-order reply can't overwrite the
  newer window's data or clobber its error banner.

## [0.11.3] - 2026-10-05

### Changed
- **Anchorage centroids near the antimeridian no longer drift toward 0°** (`plugin/wind-protection.js`): the learned place centroid's running mean averaged raw longitudes, so a boat anchored at 180° with samples straddling the seam (179.99°E and 179.99°W — meters apart on the water) produced a longitude average near 0°, poisoning every subsequent distance comparison for that anchorage. The mean now averages the wrapped ±180° longitude delta, keeping the centroid at the seam and wrapped into [-180, 180]
- **Logbook cloud-cover reads go through the Signal K v2 logentries resource API** (`plugin/ingestion.js`): tier 3 now calls `app.resourcesApi.listResources('logentries', { from, to })` in-process instead of parsing signalk-logbook's YAML day files off disk, dropping the coupling to the logbook's storage layout and the `yaml` dependency. Cloud cover arrives as a ratio 0-1 on the `environment.outside.cloudCover` telemetry pathvalue (the upstream meteo-proposal path), so the okta conversion is gone and `oktasToFraction` is removed from `plugin/solar.js`. Failure semantics are unchanged: a missing resources API, no logentries provider (logbook not installed or older than the resource API release), or a rejected listing throws so the FSM degrades to Clear Sky as before. Requires signalk-logbook with the logentries resource provider.
## [0.11.2] - 2026-10-03

### Fixed
- **A Signal K Weather provider without cloud cover no longer silently
  kills solar predictions** (`plugin/ingestion.js`): tier 2 exists to feed
  the Kasten-Czeplak irradiance synthesis, but a provider answering points
  without any `outside.cloudCover` (e.g. one serving only wind and
  pressure, such as an ECMWF open-data source without the cloud field)
  used to count as a successful tier — every forecast point then carried
  `GHI = null` while the logbook and clear-sky fallbacks below were never
  consulted. Such a response (and an empty one) now fails the tier so the
  FSM degrades to the next source instead of publishing a solar-less
  forecast. Cloud cover 0 (clear sky) remains a valid reading.
- **Wind generator deploy/stow detection no longer flaps in gusty
  marginal conditions** (`plugin/deploy-state.js`, `plugin/index.js`,
  `plugin/history-backfill.js`): with wind hovering around cut-in, a
  deployed wind generator only spins up in gusts and sits still through
  lulls — the detection read each producing sample as "deployed" and each
  quiet five-minute sample as "stowed" (observed in the wild: deployed at
  00:52, stowed at 00:57). The detection is now deliberately asymmetric:
  deployment is confirmed immediately by any positive power, while stowage
  requires 0 W **and** sustained wind clearly above startup (≥ 1.5× the
  configured `startupSpeedKnots`); in the marginal band between startup
  and the confirm threshold, 0 W holds the previous state (a deployed
  unit's high starting reluctance keeps it still through lulls — assume
  still deployed). Hydro generators get the same asymmetry at 1.25×
  `minSpeedKnots`. The live cycle and the per-sample recording use the
  window-averaged wind (new shared `averagedWindKnots` helper) and — for
  the stow side — window-averaged power, while a positive instantaneous
  reading still confirms deployment at once. The recording and both
  backfill passes thread the previous detected state through the
  detector.
## [0.11.1] - 2026-09-29

## [0.11.0] - 2026-09-29

### Changed
- **All user-facing times now render in ship's time from
  `environment.time.timezoneOffset` instead of a longitude-derived
  solar-local offset.** The new `@meri-imperiumi/signalk-ships-time`
  plugin (added to `signalk.requires`) publishes the onboard timezone in
  the `(-)hhmm` encoding of the Signal K `environment.json` schema, and
  the energy predictor consumes it everywhere it previously derived a
  stand-in offset from the vessel's longitude: advisory and recorded
  notification window times (`formatWindowTime`), deployment pointing
  reason sunrise times, the advisory dedup's local calendar day keying in
  `/api/deploy-states`, and the webapp's window selector, chart axis,
  tooltips and Events list. The longitude-derived calculations are
  removed (`solarOffsetMinutesFromLongitude`, the recorded-samples
  variant in the API, and the webapp's mirror of them); the webapp time
  module is renamed `ep-ship-time.js` with `ship*` day arithmetic
  helpers, `/api/vessel` now returns `timezoneOffsetMinutes`, and
  `setSolarOffsetMinutes` becomes `setTimezoneOffsetMinutes`. When the
  ships-time plugin is absent or has not published yet, behaviour falls
  back as before: host timezone for notification text, browser timezone
  for the webapp, UTC for the sunrise reason string.

### Fixed
- **Deployable solar deploy/stow detection no longer flaps in low
  irradiance** (`plugin/deploy-state.js`, `plugin/index.js`,
  `plugin/history-backfill.js`): on a rainy overcast morning just after
  sunrise a deployed FLINsail's output hovers around zero, flickering
  between 0 W and fractions of a watt; the inference (any positive power
  → deployed, 0 W with the sun up → stowed) read that quantization noise
  as state changes, producing multiple deploy/stow detections. The shared
  detector now applies a **hysteresis dead band**: only output above a
  capacity-scaled confirm threshold (0.5% of `capacityWp`, clamped to
  1–5 W) confirms a stowed→deployed transition, while sub-threshold
  positive output holds the previous state. A solid 0 W reading with the
  sun up still confirms stowed. The live prediction cycle additionally
  reads the same 5-minute window-averaged power the generators use
  (instantaneous reading as fallback) and gates the 0 W → stowed
  inference on the shared ~5° sun-elevation constant instead of the bare
  horizon, matching the recording and backfill paths. The per-sample
  recording and both backfill passes thread the previous detected state
  through the detector so the dead band holds across samples.
## [0.10.3] - 2026-09-24

### Fixed
- **Offline weather now serves the cached forecast hours that are still
  ahead, instead of switching to Clear Sky** (`plugin/ingestion.js`):
  the on-disk restore path gated the cache on *fetch age* (file mtime vs
  `forecastCacheHours`), so a 48 h forecast fetched more than 24 h earlier
  was discarded wholesale — hours still in the future included — and the
  plugin fell to the Clear Sky baseline with no wind data (observed in the
  wild: anchored, Internet down for 2 h, daily fetch cycle 22 h in → Clear
  Sky at the 24 h boundary). The restore is now **coverage-based**: cached
  hours are served (tagged `source: "forecast-cache"`, tier from the
  cache) until their valid time passes, and hours beyond the cache's
  coverage are filled with the stale hybrid (logbook oktas solar +
  latest-known wind) so the horizon stays complete. Only when no cached
  hour is left ahead does the full hybrid take over. This resolves work
  doc #15 update #2's deferred question ("the clear-cut drop felt wrong
  in practice").
- **An exhausted in-memory forecast is no longer served as fresh**
  (`plugin/ingestion.js`): `getForecast`'s cache hit now also requires
  future hour coverage (±30 min, matching the prediction-hour matching
  window), and the uplink cadence / offline-probe rate limits were moved
  to gate only the *network* tiers inside `fetchForecast` — the local
  ladder (disk restore + hybrid) always runs. Previously a rate-limited
  cycle kept returning a past-only forecast until the next 24 h probe.
- **A Signal K Weather provider answering from its own stale dataset is
  no longer published as a fresh tier-2 forecast** (`plugin/ingestion.js`):
  a provider response whose points are all in the past (stale provider
  cache while offline) now fails tier acceptance — zero future coverage —
  and the FSM falls through to the offline ladder instead of shadowing
  the on-disk restore with an all-past "forecast".

## [0.10.2] - 2026-09-18

### Fixed
- **The drag-reduction advisory no longer fires at rest** (`plugin/prediction.js`,
  `plugin/advisory.js`, `plugin/advisory-recompute.js`): "Stow
  mechanical generators in Xh to reduce drag" was computed from the
  ideal track's total mechanical yield, so at anchor a producing wind
  generator (the only mechanical that can yield at rest) triggered a
  drag advisory — but there is no drag at rest, and the hydrogenerator
  was usually stowed anyway (at anchor its state is undetectable: no
  flow, no power signal, only harm is algae growth). The opportunity now
  only exists while **sailing**, only for a **deployable hydrogenerator
  actually detected down** (unknown counts as deployed), never for wind
  generators or fixed mounts, and the backfill recompute mirrors this
  (hydro yield only). The notification message now reads "Stow
  hydrogenerators in Xh to reduce drag".

### Added
- **Hydro-down-while-motoring violation alert** (`plugin/prediction.js`,
  `plugin/advisory.js`, `plugin/index.js`): a deployable towed
  hydrogenerator must only be down while sailing. When the detected
  state is deployed (or unknown) while motoring, the stow recommendation
  is now flagged as an actual violation — full urgency intensity, sound
  + visual, immune to the flip cooldown — landing at the deployable cap
  (warn) instead of a visual-only planning note. Live state seeding no
  longer overwrites a producing hydrogenerator with "stowed" just
  because the boat is motoring (prop wash spinning the impeller is
  positive evidence it is down).

## [0.10.1] - 2026-09-17

### Added
- **Configurable AC (inverter) power paths** (`acPowerPaths`):
  the AC consumption feeding the load profile's AC bins was read
  from a hardcoded `electrical.venus.acPower` path specific to one
  boat. The new top-level `acPowerPaths` setting takes any number
  of Signal K paths (summed per sample — multi-inverter boats can
  list them all), wired through the live subscription, the
  prediction engine's load-profile learning, and the history
  backfill replay. The default is the Venus plugin's standard
  `electrical.venus.vebusDcPower` (VE.Bus inverter DC draw);
  boats whose primary inverter is not on VE.Bus set their own
  path. Migration: configurations that relied on the old hardcoded
  path must add it to `acPowerPaths` explicitly.

### Fixed
- **Background prediction cycles can no longer outlive plugin
  shutdown** (`plugin/index.js`): prediction cycles fired
  fire-and-forget from four places (the periodic interval, the 10 s
  initial-prediction delay, the first-GPS-position edge, and the
  uplink-online edge) were never tracked or cancelled by `stop()`.
  A cycle still inside its forecast fetch when the plugin stopped
  kept writing weather-cache files into the data directory
  afterwards — on Windows this raced directory removal with
  `ENOTEMPTY` (the flaky "wind generator detected as stowed" test),
  and a plugin restart left the old instance's pending initial
  cycle running against the old data directory. `stop()` now sets a
  stopped guard (late cycles bail at entry and mid-cycle), clears
  the initial-prediction timer, and waits for in-flight cycles
  before returning.
- **Webapp now follows sun-day jumps at the date line** (`public/`):
  crossing the International Date Line (e.g. at ~173°W where the line
  bulges east) flips the longitude-derived solar-local offset by ~24h
  and the crew's calendar date jumps a day. The webapp used to miss
  that jump and render one day behind: `/api/vessel`'s offset was
  fetched only at load (a long-lived session kept the pre-crossing
  frame forever), and an offset change preserved the previously picked
  calendar date instead of re-anchoring the live window on the sun-day
  containing *now*. The offset is now re-fetched on every prediction
  cycle, and the window selector tracks the live sun-day (advancing at
  solar midnight, following date-line jumps) until the user navigates
  to a specific window, which stays pinned. The solar-midnight anchor
  arithmetic moved into `public/ep-solar-time.js` next to the formatters
  (one source of truth, testable under node).

## [0.10.0] - 2026-09-17

### Added
- **SQLite is now the recording store** (`plugin/storage.js`):
  cycle metadata plus one row per forecast hour (windowed reads never
  parse out-of-window forecast JSON), samples and wind-protection
  observations as JSON rows, keyset-paginated windowed reads that yield
  to the event loop, write-time normalization of deploy actions and
  spans, and SQL winner resolution (freshest prediction per hour) for
  the aggregated endpoints. Measured on production-scale data (30 days
  of 168h forecasts, the case that used to time out): week view 36 s →
  ~0.4 s with worst event-loop stall ~0.1 s (was multi-second).
- **Automatic NDJSON conversion** (`plugin/storage-migrate.js`): on
  first start with an existing `recordings/` directory, day files are
  imported in per-file transactions (tolerant of torn/unknown lines)
  and the directory is renamed to `recordings-ndjson/` as a
  manual-delete backup. Files are never imported twice: each filename
  is committed to a done-list in the same transaction as its rows, and
  re-runs are a no-op.

### Changed
- `plugin/recorder.js` (NDJSON day files) is removed; all consumers
  (API endpoints, restart-seed queries, history backfill, the
  backfill-advisories CLI) read and write the SQLite store. Sticky-field
  and deploy-state backfill rewrites are streamed row UPDATEs instead
  of whole-file rewrites. `bin/backfill-advisories.js` imports legacy
  NDJSON first when present and recomputes against the store.
- `/api/summary` and aggregated `/api/predictions` no longer load cycle
  records at all — they aggregate SQL winner rows (response shapes
  unchanged).
- `engines.node` is now `>=22.5.0`: the storage layer uses the
  built-in `node:sqlite` (unflagged from Node 23.4; on Node 22.5–22.x
  the server must run with `--experimental-sqlite`, which is the
  installer's business — the plugin fails fast with both remedies in
  the message when the builtin is unavailable).

## [0.9.0] - 2026-09-09

### Added
- **Hydrogenerator predictions can use the vessel's active polar.**
  When a polar tool publishes the Signal K `polars` resource and
  `polars.activePolar` (e.g. signalk-polar-management), the plugin
  fetches the table in-process each cycle and estimates future boat
  speed per forecast hour from the forecast wind (speed + direction
  against the current heading, with COG fallback) while sailing. This
  feeds the hourly hydro yield (no more constant current-speed snapshot
  for the whole window), the hourly deploy/stow actions, the
  good-output window, and a new `recommendedStateTime` for hydro
  verdicts ("wind builds to deploy-worthy speed at 15:00"). The
  published `polars.performanceFactor` is applied as a derating.
  Strictly optional and configuration-free: with no polar selected,
  no provider installed, or no wind direction in the forecast, every
  consumer falls back to the previous observed-speed behavior.
- **Engines can be detected and modeled via their alternator / DC-DC
  charger paths.** New optional per-engine config `alternatorPowerPath`
  and `alternatorModePath` (e.g.
  `electrical.chargers.alternator.power` /
  `.chargingMode`): an active charging mode — bulk, absorption, float —
  or positive output marks the engine as running regardless of
  propulsion instrumentation. The mode is checked first and is the
  truthful signal: a DC-DC charger tapers to a trickle in
  absorption/float while the engine still runs, so watts alone go blind
  late in the charge. When `alternatorWatts` is unset, the measured
  output also models the ideal track's alternator contribution. Both
  paths are subscribed when configured.

### Fixed
- **The 24h outlook no longer fabricates critical/deficit from a
  broken forecast.** 2026-08-31 incident: a degraded tier-1 fetch served
  24 h of ghi-less points that slipped past the ingestion degenerate
  guard, and with solar arrays configured the ideal track showed zero
  production — the outlook reported "critical" on a bank at 98% in
  absorption (projected drain to 11%), then "deficit" once the engine
  was running (its configured alternator didn't out-pace the load).
  The outlook now applies the same transient guard the combustion
  advisory already uses: when solar arrays are configured and the
  window's total solar is exactly zero with daylight in the window
  (i.e. not polar night), the forecast is data-degraded — no outlook is
  published rather than a fabricated trajectory. Solar-less boats
  (wind/hydro only) are exempt and keep full deficit reporting.
- **Motoring is no longer invisible on boats without propulsion
  instrumentation.** Engine-running detection relied solely on
  `propulsion.*` paths; a Victron-only setup has none, so `engineRunning`
  read null forever — with the engine charging hard, the 24h outlook
  kept showing "deficit" (2026-09 incident: critical while sailing in
  light air with the hydrogenerator stowed, then deficit after starting
  the engine, while the alternator bulk-charged the bank). The battery
  shunt now provides a fallback signature: Venus `dcPower` is
  `shunt + solar`, so `dcPower + measured wind/hydro = load − alternator`;
  a balance more than 150 W below zero means a combustion source is
  charging (a genset charger reads the same — deliberate, see below).
  Shore power defeats the signature. When the aggregate detector fires,
  engines whose per-instance detection is unknown (null) contribute
  their configured `alternatorWatts` to the ideal track. The same signal
  gates solar learning and the load profile (below).
- **Load learning no longer absorbs engine-running and shore-power
  samples into the rolling average.** `addSample` pushed every sample
  into the 3-hour rolling window before the engine/shore gates applied
  (only the binned EMAs were gated). While motoring, the shunt goes
  negative and the reconstruction clamps each sample to 0 W, dragging
  the fallback average toward zero — an optimistic load estimate. The
  rolling average now skips engine-running and shore-power samples
  exactly like the bins (and like surplus mode already did).
- **Deployable-generator detected states no longer flap on flickering
  output.** The live inference read the *instantaneous* power path, so a
  hydrogenerator producing 0↔20 W at its cut-in speed flipped its
  detected state between deployed and stowed on every 5-minute sample
  (78 flips over the 2026-08-30 – 09-05 passage, 49 on the worst day) —
  each mismatch against the recommendation nagging "deploy/stow
  hydrogenerator". The inference now reads the same 5-minute
  window-averaged power the solar learning uses (generator power paths
  are tracked in the history map), and the hydro 0 W-while-sailing
  stow test uses the sustained STW average.
- **Hydrogenerator deploy/stow verdicts no longer flap or fabricate.**
  The verdict compared the *instantaneous* speed through water against
  hard thresholds, so surfing over the stow limit or a lull below
  cut-in flipped the recommendation every cycle (the flip cooldown only
  holds notifications, not the published delta). Verdicts now use a
  10-minute window average (with a 1 kn hysteresis band on each
  threshold: a stow-for-fast holds until the sustained speed is 1 kn
  under the limit, a deploy holds through lulls 1 kn below cut-in).
  A missing paddlewheel no longer fabricates "sailing too slow (0.0kn)":
  speed falls back to SOG (labelled "SOG (no STW)" in the reason), and
  with no speed source at all the last verdict — or the detected state —
  is held with an honest "no boat speed data" reason.
- **Wind-generator verdicts no longer fabricate calm on windless
  forecast tiers.** `getMaxForecastWind` collapses an all-null forecast
  (tier 3/4 carry no wind) to 0 kn, so a down weather API stowed the
  wind generator with "forecast wind too low (0kn < 5kn)" while real
  wind blew. When the forecast tier carries no wind at all, the verdict
  basis is the measured nowcast (true → over-ground → apparent wind,
  observed gust), with reasons labelled "measured"; with neither
  forecast nor measurement the detected state is held ("no wind data")
  instead of inventing calm. A forecast that carries wind still governs.

## [0.8.2] - 2026-09-05

### Fixed
- **Week/month timeline views no longer time out on production-scale
  recordings.** Opening the week view on the boat served
  `Failed to load data: /api/predictions timed out after 30s`: the webapp
  fires all five window endpoints at once, and each independently
  re-read and re-parsed the same multi-megabyte day files — every line of
  every file was JSON-parsed even when the record type was discarded,
  and every cycle-serving endpoint read its window twice (default 24h
  lookback, then a full re-read with the real forecast horizon). Three
  changes: `readRecords` now skips lines of foreign record types before
  parsing them (day files are dominated by cycle records carrying the
  complete forecast array, so sample reads were parsing megabytes of
  cycle JSON just to discard it); the cycle lookback starts from the
  configured forecast horizon (`weather.forecastHours`, clamped to
  24–168h) so the adaptive re-read only happens when recorded cycles
  carry a longer horizon than configured; and concurrent identical
  window reads are shared in-flight between endpoints (once a read
  settles it is forgotten, so freshly appended records always show).
  `/api/summary` also loads its samples and cycles in parallel so it
  joins the shared reads instead of re-reading after they settle. On a
  benchmark with 30 days of realistic recordings (96 cycles/day,
  168h forecasts — 7.4 MiB/day files) the full week-view fan-out went
  from 36s (timeout) to ~6–10s; at the default 48h horizon from ~9s to
  ~4s. `hourlyPredictions` additionally parses dates once per cycle and
  per forecast point instead of per comparison (week windows run it over
  hundreds of thousands of points).

## [0.8.1] - 2026-09-05

### Fixed
- **Webapp API fetches now carry a client-side timeout, so a response
  that never lands can no longer stick the app on "Loading…" forever.**
  The previous fix made `/api/retro-predicted` cache-only (the response
  can no longer stall behind WAN round-trips), but the client still
  awaited all endpoints with no deadline: any request whose response
  never arrives (wedged connection, server event loop starved by a heavy
  cycle) left `refresh()`'s `Promise.all` pending indefinitely with the
  chart on "Loading…" and no error shown. Every fetch (window endpoints
  and `/api/vessel`) now uses `AbortSignal.timeout` (30 s / 10 s), and a
  timeout surfaces as a readable banner naming the endpoint that hung —
  which doubles as a diagnostic for the next occurrence. The stream-
  driven refresh keeps retrying on the next prediction cycle, so a
  transient hang recovers on its own.

## [0.8.0] - 2026-09-05

### Fixed
- **WPF no longer learns from measured wind posing as forecast, and strong
  protection claims now require proof.** At an anchorage visited without a
  real forecast (metered uplink: tier 1 skipped by design, no tier-2
  provider, on-disk restore past its staleness window) the ingestion FSM
  serves the stale-boundary hybrid, whose wind is the latest-known
  *measured* wind. The WPF learning tick compared that against the live
  measured wind — a self-comparison whose ratio is ~1 by construction —
  and cemented factor ≈ 1.0 ("WPF 100%", no protection) at exactly the
  places where shelter learning matters most. Learning now waits for a
  real forecast tier (live fetch or on-disk restore), and the history
  replay likewise refuses weather hours tagged tier 3/4 (their wind, if
  any, is a measured nowcast cached by the live fallback). On top of that,
  strong claims are evidence-gated: a single observation can never claim
  more than 90% shelter (the learnable ratio is floored at 0.1, so 100%
  protection is unreachable by construction — a near-zero measured wind
  is at least as likely a stuck anemometer as a wind-free anchorage), and
  a resolved factor below 0.5 (protection above 50%) is only applied once
  its bin has accumulated ten accepted samples — including via fallback
  donors, whose borrowed values are gated at the same threshold. Learned
  factors from stores persisted before the gate start unproven and
  re-prove themselves as fresh samples arrive.
- **The weather cache no longer silently drops wind.** Archive fetches
  return wind in knots while the cache persists only the m/s fields, so
  every cached archive day was written with null wind — starving the WPF
  history replay (and the retro overlay's wind-based numbers) of forecast
  wind for any day served from cache. The writer now normalizes both
  shapes; cached days surface on the track in knots with their tier, and
  a cached real-tier day whose hours carry no wind at all (corrupted by
  the old writer) is treated as a cache miss and re-fetched instead of
  permanently blocking the archive wind for that day.
- **The webapp no longer hangs on "Loading…" when the weather cache is
  cold.** `/api/retro-predicted` fetched Open-Meteo archive weather on the
  request path: with an unreachable uplink each uncached day burned the
  full retry backoff (~30 s/day), and with a blackholed uplink the fetch
  never settled at all — the endpoint never responded and the webapp (which
  awaits all endpoints together) sat on "Loading…" indefinitely. The
  response now serves cache-only weather and never touches the network;
  when the uplink is online and unmetered a background warm fills the cache
  for later loads (same "never buy bytes the user did not opt into" rule as
  the forecast tiers, work doc #19). Archive fetches also gained a 10 s
  per-attempt timeout, so a stalled (accepting connections but never
  answering) uplink can no longer hold a backfill or the warm on the
  transport's multi-minute timeout.

### Changed
- **`windProtection.correctedSpeed`/`correctedGust` now publish a measured
  nowcast when the active forecast tier carries no wind.** Tiers 3/4
  (logbook oktas, clear sky) have no wind data, which left the corrected
  wind paths null on forecast-degraded days (e.g. a whole offshore passage
  on a metered uplink) — the instrument panel lost wind entirely. The
  corrected paths now use the current forecast hour's wind when the tier
  has one, otherwise the current measured wind (true → over-ground →
  apparent; gust from the recent-max estimate), in both cases adjusted by
  the wind protection factor like a forecast would be (identity under way
  or with nothing learned). `forecastSpeed`/`forecastGust` stay
  forecast-only — null when the tier has no wind — so a real forecast
  remains distinguishable from a measured nowcast.
- **Weather and logbook tiers now talk to the Signal K server the plugin
  runs inside, in-process — no more localhost HTTP reads** (work doc #17
  follow-up). Tier 2 calls `app.weatherApi.getForecasts()` directly — the
  same object the server's `/signalk/v2/api/weather` REST routes wrap — so
  a GRIB weather provider registered by another plugin answers without
  HTTP, and tier 3 reads signalk-logbook's on-disk YAML day files from the
  server's plugin data directory (parsed with the new `yaml` dependency,
  the same parser the logbook writes with). The `weather.apiBaseUrl` and
  `weather.apiToken` options and the HTTP loopback machinery (base-URL
  resolution, auth headers, 401/403 surfacing) are removed: no ports to
  guess, no admin-level device tokens, no self-signed-TLS rejections.

### Fixed
- Same-server weather and logbook reads no longer fail against whatever
  else listens on `localhost:3000`. The removed HTTP reader took the
  listen port from `app.config.port`, which does not exist — the real port
  is `app.config.settings.port` — so on a server listening on port 80 every
  weather (GRIB) and logbook request 404'd against an unrelated service.
  Combined with the metered-uplink Open-Meteo skip (0.7.0), this left a
  6-day offshore passage with no working weather tier below the WAN
  download, and the FSM degraded to the Clear Sky fallback for the whole
  trip.

## [0.7.0] - 2026-08-28

### Changed
- **Metered uplinks no longer download their own forecast** (work doc #19).
  When `network.internet.state` is `metered` (volume-billed link: satellite,
  roaming LTE), the ingestion FSM skips the tier-1 Open-Meteo fetch and reads
  tier 2 — the same-server Signal K Weather provider — instead, reusing
  forecasts a weather provider plugin has already downloaded under its own
  data budget. If no provider answers on a metered link, the FSM uses the
  offline ladder (on-disk restore, stale hybrid, Clear Sky) rather than
  buying a WAN download. Unmetered `online` behavior is unchanged.

## [0.6.0] - 2026-08-27

### Changed
- **Webapp restyled to the Lille Ø tactical console theme.** The
  custom rounded-panel styling is replaced by the Signal K UI spec:
  flat geometry (zero border-radius), 2px corner brackets and faint
  themed borders on cards, uppercase tracked labels over massive
  monospace `tabular-nums` data values, hardware-style buttons and
  inputs (48px touch targets), and the events list rebuilt as a
  three-column pseudo-console (timestamp | message | bracketed status).
  The chart's series palette is extended beyond the spec's semantic
  colors (hydro blue, gust violet) with matching day/night variants so
  every series stays readable in both modes.

### Added
- **Day/night theme reactivity in the webapp.** The Signal K stream now
  also subscribes to `environment.mode` (throttled with `minPeriod`) and
  applies `data-mode` to the document root, shifting the whole UI
  between day (high visibility) and night (dimmed, rhodopsin-friendly)
  intensity without a reload.
- **Connection resilience and offline indicator.** The stream reconnects
  with exponential backoff (1s doubling to a 30s cap, reset after a
  successful connect) and the header shows a `[ LIVE ]` / `[ OFFLINE ]`
  status chip.
- Headline figures gained SI-prefix formatting for watts (kW) and
  megawatt-hours, and now surface the SoC range and mean prediction
  error as primary values.

## [0.5.0] - 2026-08-25

### Added
- **Surplus-mode gate for consumption learning (work doc #18).** Load
  profile samples taken while a surplus opportunity is active — inside the
  forecast surplus window, or with an instrumented elective load
  (`surplus.opportunisticLoads[].statePath`) running — are no longer
  learned as baseline consumption, and are also kept out of the
  rolling-average fallback. Elective-load draw (watermaker, ice maker)
  previously inflated the day bins, producing spurious deficit alerts and
  suppressing the very surplus advisories that suggested running the loads.
  Historical replay is unaffected (surplus state isn't reconstructed from
  history yet).
- **Authenticated reads of this server's own API (work doc #17).** The
  Signal K Weather API and signalk-logbook reads now authenticate when
  server security is enabled: new `weather.apiToken` option (device
  token from the Signal K Access Request flow, approved with **Admin**
  permission — readonly approval still gets 401 on plugin routes) is sent
  as both `Authorization: Bearer` and `JAUTHENTICATION` cookie, and a 401/403
  is surfaced via `app.error` with a fix hint instead of silently degrading
  to Clear Sky.

### Changed
- Same-server API base URL now defaults to
  `http://localhost:<app.config.port>` (same instance as the plugin) instead
  of the non-existent `system.host` Signal K path; overridable via the new
  `weather.apiBaseUrl` for reverse-proxy or remote-server setups.

### Fixed
- The ideal-track solar yield no longer counts deployable arrays
  (FLINsail) while the vessel is under way. `runPrediction`'s yield loop
  previously applied only the gust gate, ignoring the per-hour ideal states
  from `computeDeployableSolarStates` (which stow deployable solar under
  way), so sailing in sub-limit gusts inflated `idealSoC` — skewing the
  energy-outlook status optimistic and delaying or suppressing genset/engine
  run recommendations (#11, #15 update #4). Fixed arrays are unaffected;
  the detected track still models an actually-deployed array via its
  skip-stow-gate path.
- Forecast cache-hit logging no longer spams. `getForecast()` is called
  on the 15-minute prediction cycle *and* on every wind-protection
  learning run (throttled to 5 min), and each call logged when it served
  the cached forecast ("Using cached forecast…", "…serving stale
  in-memory forecast"). These are the expected, normal-case returns, so
  they now log once per fetch and stay quiet on repeat cache hits until
  the next actual fetch resets the flags.

## [0.4.0] - 2026-08-24

### Added
- **Combustion sources as deployable generators (#11).** Gensets and
  engine alternators are now first-class deployable energy sources alongside
  solar/wind/hydro, modeled as two reluctance tiers (genset below engine):
  - New `engines[]` config (each with a Signal K propulsion `id`, optional
    display `name`, and `alternatorWatts`; `alternatorWatts: 0` marks an
    electric drive that must never generate a run recommendation) replaces
    the old single `battery.engineAlternatorWatts`. Existing configs are
    normalized into a default `{ id: "main" }` engine at load time.
  - New `gensets[]` config (each with `id`, `outputWatts`, and optional
    `statePath`/`powerPath` for run detection).
  - New `combustion` tier settings: per-tier `sustainedHours`,
    `minRunMinutes`, `cooldownHours`, `socMargin`, and engine-only
    `nightHold` (engine recommendations are held for sunrise when the
    breach happens overnight; gensets run at night).
  - The engine tier escalates only when no genset is configured or the
    genset is already running; each tier recommends at most one source
    (largest output wins).
  - Combustion run recommendations publish through the existing deployment
    channel (`electrical.energy.prediction.deployment.<id>.*`) with a
    `runHours`/`windowStart`/`windowEnd` window, plus `engine_run` and
    `genset_run` notifications with "Run engine for 2.5h between …" phrasing
    and concurrent "load it well" elective-load suggestions sized to the
    source's output.
- **Renewables flip-cooldown hysteresis (#11).** Deploy/stow recommendations
  for renewables no longer re-nag on transient condition flips: each
  deployable's reluctance sets a cooldown band (low 1 h, medium 2 h, high 8
  h, per-device overridable via `flipCooldownHours`) during which an
  *opposite* recommendation is published as a delta but not notified. An
  actual over-limit condition (gusts already at the limit) always breaks
  through.
- A single glanceable energy-outlook delta for instrument panels:
  `electrical.energy.prediction.status` — one of
  `surplus` (bank fills to 100% and production is curtailed), `rising`
  (projected SoC ends >5 points above now), `stable` (within 5 points),
  `deficit` (ends >5 points below now), or `critical` (projected SoC
  dips below the chemistry threshold: 30% LiFePO4, 45% lead-acid — set via
  the new `battery.chemistry` config, default `lifepo4`). Critical is
  checked before surplus (a full-then-empty day still warns). Computed
  from the ideal track over the next 24 h by
  `PredictionEngine.getEnergyOutlook()`, published every cycle with
  metadata.
- `electrical.energy.prediction.net` (`Wh`) — estimated net energy
  balance over the next 24 h on the ideal track: positive when the
  battery is projected to rise (a surplus, even when it never reaches
  the 100% curtailment threshold), negative when projected to fall (a
  deficit). This is the bank trajectory; curtailment surplus is
  reported separately at `electrical.energy.prediction.surplus`. `0`
  when no prediction is available. Also exposed on
  `getEnergyOutlook()`'s return as `net24hWh`.
- `electrical.energy.prediction.weather.validTo` (`timestamp`) — when the
  current forecast coverage ends (end of the last covered hour), alongside
  the existing source/valid-hours paths.
- `electrical.energy.prediction.forecast.solar` (`Wh`) and
  `…forecast.consumption` (`Wh`) — estimated 24 h solar production
  (ideal track) and house consumption from the current prediction.
- `environment.wind.gust` (`m/s`) — derived gust (max of recent wind
  speed samples, the same recipe WPF learning uses; no dedicated gust
  sensor assumed) published every cycle at the standard Signal K path,
  null when there isn't enough wind data.

### Fixed
- Observed gusts now drive a stow recommendation. Previously only
  *forecast* gusts fed the deployable-solar (FLINsail) and wind-generator
  stow verdict, so a real gust already at the limit produced no
  notification when the forecast was calm. The live (observed) gust —
  max of recent `environment.wind.speed*` samples — now overrides the
  forecast for the current-hour stow verdict, and an over-limit
  observed gust is treated as an *actual* condition that breaks through
  the renewables flip-cooldown and always notifies ("Stow now, observed
  gusts 25kn ≥ limit 20kn").
- Bad-cycle protection: a degenerate weather forecast — hours with no
  weather signal at all (every hour GHI 0/null, wind 0/null, gust 0/null;
  observed in the wild as published 0 Wh solar / 0 kn wind / null
  corrected-wind cycles) — is now rejected at every layer instead of being
  published, recorded, and cached as a confident "success":
  - `parseOpenMeteoResponse` throws on payloads whose radiation, wind and
    gusts are all zero (complements the existing all-null check), so the
    FSM falls through to the next tier.
  - The tier-fetch loop treats a degenerate forecast as a failed tier
    (never caches it).
  - Cache restore ignores a poisoned (all-zero) on-disk cache and falls
    to the stale hybrid / Clear Sky.
  - The prediction cycle itself skips a degenerate forecast (defense in
    depth) and keeps the last good cycle's engine state, deltas and
    wind-protection values until a good forecast arrives.
  A real forecast always carries signal — daytime GHI, or wind in polar
  night — so the gate cannot reject legitimate weather.
- The wind-protection Signal K paths no longer double-apply the learned
  factor: `publishWindProtection` read its "forecast" from the engine's
  `lastForecast`, which already carries the wind-protection correction
  (factor + 10 m → device-height translation), and then corrected it a
  second time — so `correctedSpeed`/`correctedGust` published values like
  0.99 m/s where the correct once-corrected value was 3.3 m/s, and
  `forecastSpeed`/`forecastGust` published the corrected value instead of
  the raw forecast. The engine now also keeps the raw (pre-WPF) forecast
  (`lastRawForecast`) and the publisher reads that, so `forecastSpeed` is
  the raw forecast and `correctedSpeed` applies factor + height exactly
  once. The prediction engine's own gates were unaffected (they consume
  the corrected forecast once, by design).

### Changed
- Wind speeds are now carried in m/s (Signal K's standard unit) in the
  prediction engine's internals and in the wind-protection Signal K
  deltas. Knots survive only at the boundaries where humans or existing
  on-disk formats expect them: the plugin config schema (thresholds stay
  `*Knots` keys, converted at the config-read boundary; manufacturer
  power-curve speed axes are converted likewise), the recorder's on-disk
  sample/observation format, the HTTP API and webapp wind figures, and
  user-facing reason/notification strings. In detail:
  - Forecast ingestion (Open-Meteo, Signal K Weather API, logbook hybrid,
    weather cache) produces `windSpeedMs`/`gustSpeedMs`; the weather cache
    reads legacy `*Knots` entries with conversion.
  - `PredictionEngine` stores/reads m/s throughout (`windSpeedMs`,
    `gustSpeedMs`, `limitMs`, `currentGustMs`, …); deployment-recommendation
    objects carry `currentGustMs`/`currentSpeedMs`/`limitMs`.
  - The wind-protection delta paths dropped their unit suffix and now
    carry m/s with `units: "m/s"` metadata:
    `…windProtection.forecastSpeed`, `…forecastGust`, `…correctedSpeed`,
    `…correctedGust` (previously `…SpeedKnots`/`…GustKnots`).
  - `…windProtection.correctedSpeed`/`correctedGust` are now published
    even when no wind-protection factor applies (unlearned place, at sea):
    they carry the uncorrected forecast (identity passthrough) so consumers
    always see wind on these paths.
  - `getHourlyForecast()` (recorder/`forecast.hourly` blob/HTTP API)
    continues to render `windSpeedKnots`/`gustSpeedKnots` at its output
    boundary; the engine-internal fields feeding it are m/s.
  - The hourly prediction no longer rounds stored wind values to one
    decimal; rounding happens at display boundaries (knots rendering in
    `getHourlyForecast`) only.
- Signal K path names under `electrical.energy.prediction` no longer
  embed units; the unit lives in the path's metadata (`units: "Wh"`),
  matching the wind-protection paths above and Signal K convention.
  Published paths renamed (breaking for external consumers reading these
  by name):
  - `…surplusWh` → `…surplus` (the scalar; `…surplus.from` / `…surplus.to`
    are unchanged, so `surplus` is now a clean parent path).
  - `…deployment.<id>.missedYieldWh` → `…deployment.<id>.missedYield`.
  The new `…net` and `…forecast.solar` / `…forecast.consumption` paths
  (see Added below) are unitless by construction.

### Added
- Two new Signal K deltas expose the weather-forecast status the
  current prediction is built on, so the crew can see at a glance whether
  they're on a real forecast or a degraded fallback:
  - `electrical.energy.prediction.weather.source` — the forecast source
    name in use this cycle (e.g. "Open-Meteo", "Signal K Weather API",
    "Signal K Logbook", "Clear Sky Baseline"), or null when no forecast is
    available. Short text, not a tier number; the tier-2 string names the
    Signal K Weather API itself so the provider is identifiable.
  - `electrical.energy.prediction.weather.validHours` (`h`) — how many
    hours the current forecast actually covers (the prediction's
    effective horizon). Can be shorter than the configured horizon when
    a tier returns fewer hours (e.g. "valid 2h") or the full 48h on a
    fresh Open-Meteo fetch. 0 when no forecast is available.
  Published each prediction cycle via `publishAll` (data, not a
  notification), with `sendMeta` metadata for both paths.
- Signal K metadata for the surplus-energy paths
  `electrical.energy.prediction.surplus` (`Wh`), `surplus.from` and
  `surplus.to` (`timestamp`), emitted by `sendMeta` alongside the existing
  `timeToFull`/`timeToEmpty`/wind-protection/deployment meta. Consumers and
  instrument panels can now render the surplus value and window endpoints
  with correct units and labels.

### Changed
- The sunrise time in the solar-panel pointing recommendation
  ("Point starboard for morning, sun rises 16:54") now renders in the
  vessel's solar-local time, not the server's host timezone (which on a
  UTC-locked marine box showed UTC). The surplus and engine-run advisory
  windows were already solar-local; this closes the last server-side
  user-facing string that used the host clock. The solar-local offset is
  derived from the vessel's longitude, the same source used everywhere
  else. `solarOffsetMinutesFromLongitude`, `formatLocalHHMM` and
  `formatLocalMonthDay` moved from `advisory.js` to the shared `format.js`
  so the prediction engine (which builds the pointing reason) can use them
  without depending on the advisory layer; `advisory.js` re-exports them for
  existing callers.
- Surplus-energy estimates are now computed precisely from the ideal
  SoC track: surplus is the production that would not be stored into the
  battery because SoC is at 100% — i.e. `max(0, net − (1.0 − socStartOfHour)·
  capacityWh)` per hour, where `socStartOfHour` is read from the clamped
  prediction track. The previous headroom state machine over-counted by
  granting the absorption tail once at the full hour then treating the
  next hour as already full, and re-derived headroom with its own
  discharge/refill rules instead of reading the track's actual clamped
  SoC. The new figure matches the prediction's own SoC clamp loss exactly.
  The reported window now also starts at the first hour that actually
  curtails energy (when the bank reaches 100%), not at the `fullThreshold`
  (≥0.95) hour used only as the gating anchor.
- All user-facing times in the webapp now render in the vessel's
  solar-local frame, not the browser's civil timezone. A new shared
  formatter (`public/ep-solar-time.js`) shifts instants by the
  longitude-derived offset and formats with UTC getters, so the day/week/
  month window, the chart's axis labels and tooltip, and the Events list
  event times all agree — a surplus at solar 14:12 shows as 14:12
  everywhere. The offset is fetched once from `/api/vessel` and pushed to
  the selector, chart and Events list, so the pieces can't drift apart on
  a stale fetch. Falls back to the browser timezone when the vessel
  position is unknown.
- The webapp's day/week/month window now anchors on the vessel's true
  solar-local midnight (the UTC instant `Date.UTC(y,m,d) − offset·60·1000`),
  not UTC midnight of the solar-local date. At UTC−10 the sun-day now
  starts at 10:00 UTC (= 00:00 solar-local) rather than 00:00 UTC (= 14:00
  the previous civil day, which read as "the day starts in the
  afternoon"). Derived from the current longitude via the new `/api/vessel`
  endpoint, so "today" is the sun-day the crew experiences — the same day
  the surplus/deficit advisory dedup keys on.
- Surplus and deficit (engine-run) advisories in the Events list are now
  stamped with `forecastAt` (the cycle run time that produced them) and a
  `stale` flag. A historical advisory that a newer forecast overtook —
  the crew acted on the surplus and ran loads, the weather changed, … —
  is kept as a record but dimmed, struck through, and marked
  "overtaken by a newer forecast" rather than reading as a live current
  opportunity. Mirrors the recommendation-withdrawal logic: the newest
  cycle covering a sun-day wins; if it covers the day but has no advisory
  of that type, the prior advisory is marked stale rather than dropped.

### Added
- `GET /api/vessel` returns the vessel's solar-local UTC offset (minutes,
  east positive) from the current longitude, for the webapp to anchor its
  window and render event times in the crew's solar-local frame. Returns
  null when the position is unknown. Documented in the OpenAPI spec.

## [0.3.0] - 2026-08-23

### Changed
- The webapp's deploy/stow events section is now a general "Events" list
  that also shows surplus and deficit (engine-run) notifications recorded
  per prediction cycle, interleaved by time with detected and recommended
  deploy/stow transitions. Surplus events render the elective
  (opportunistic) loads the surplus could run — with run-time estimates
  and already-running loads skipped — going beyond the terse notification
  text. Recorded cycles now carry an `advisories` array, surfaced via
  `/api/deploy-states` as `advisories`.
- The engine-run (deficit) advisory now reports the run time needed to
  keep the battery bank above the minimum safe floor and recover — not
  the time to charge to 100% (the old `getDeficit`-based math produced a
  full-charge duration, e.g. 24h for a half-empty bank, which is neither
  what the crew needs nor actionable). A transient guard now rejects
  degenerate cycles with no solar at all (the signature of a shunt-
  synchronize / empty-weather glitch where the SoC reading falls back to
  0.5 and the weather track comes back empty), and the run time is
  capped to the forecast horizon, so a single bad cycle can no longer
  manufacture a multi-day "run the engine" nudge.

### Added
- `bin/backfill-advisories.js` CLI recomputes the surplus/engine-run/
  stowage advisories for recorded cycle records across a date range and
  writes them back into the JSONL day-files in place. This retroactively
  populates the `advisories` field on old cycles (so the webapp Events
  list shows surplus/deficit history for verification) and overwrites
  any transient advisory a glitchy cycle may have recorded — the
  corrected logic now yields no engine-run advisory for those cycles.

## [0.2.0] - 2026-08-23

### Changed
- The surplus-energy notification no longer lists per-load consumption
  suggestions (e.g. "Watermaker (150W) for ~8h"); it now just reports
  when the surplus window happens and how much energy is available
  (plus the sustained wattage). The opportunistic-loads configuration and
  the `AdvisoryPublisher.isLoadRunning` helper are retained for a richer
  suggestion surface in the webapp.
- Uplink status for forecast fetch cadence now reads the Signal K
  `network.internet.state` path (provided by the required
  `signalk-internet` plugin) instead of the Starlink-specific
  `network.providers.starlink.status` and LTE `networking.lte.connectionText`
  paths. `network.internet.state` values `online` and `metered` both count
  as internet available for fetching.
- Surplus and engine-run advisory notification messages now render their
  time windows in solar-local time derived from the vessel's longitude, so a
  server clocked in UTC still surfaces crew-local clock times. Emitted
  `surplus.from` / `surplus.to` deltas remain ISO 8601 UTC.

## [0.1.0] - 2026-08-23

### Added
- Initial version
