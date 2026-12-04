/**
 * Tests for history backfill: weather parsing, replay branching,
 * generator validation, recordings gap-fill, and populate integration.
 * @file backfill.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  fetchHistoricalWeather,
  fetchHistoricalWeatherTrack,
  interpolateWeather,
  replayHistory,
  replayGenerators,
  replayLoadProfile,
  replayWindProtection,
  backfillSamples,
  buildCarriedState,
  populateFromHistory,
  historyHeaders,
  queryHistory,
} = require("../plugin/history-backfill.js");
const {
  writeWeatherCache,
  readWeatherCache,
} = require("../plugin/weather-cache.js");
const { SolarMatrix } = require("../plugin/learning.js");
const {
  LoadProfile,
  StateClass,
  SunPhase,
} = require("../plugin/prediction.js");
const { RecordStore } = require("../plugin/storage.js");

/** Opens a record store on a (temp) data dir for backfill tests. */
function openStore(dataDir) {
  const store = new RecordStore({ debug() {}, error() {} }, dataDir, {});
  store.open();
  return store;
}

/** Latitude/longitude with a high sun at fixture noon (French Polynesia) */
const LAT = -18.86;
const LON = -159.8;
/** 2026-08-20T22:00Z = local noon */
const NOON = Date.parse("2026-08-20T22:00:00Z");

function makeWeather(t) {
  return [
    {
      time: new Date(t - 3600000),
      ghi: 700,
      cloudCover: null,
      windSpeedKnots: 15,
      gustSpeedKnots: 20,
      windDirectionDeg: 90,
    },
    {
      time: new Date(t),
      ghi: 800,
      cloudCover: null,
      windSpeedKnots: 15,
      gustSpeedKnots: 20,
      windDirectionDeg: 90,
    },
  ];
}

/** History /values fixture (anchored, no AWA, no power) */
function makeHistoryData() {
  return {
    values: [
      { path: "electrical.solar.test.power" },
      { path: "electrical.batteries.house.capacity.stateOfCharge" },
      { path: "navigation.state" },
      { path: "environment.wind.angleApparent" },
      { path: "navigation.speedThroughWater" },
      { path: "electrical.dcsource.wind.power" },
      { path: "electrical.venus.dcPower" },
      { path: "electrical.venus.vebusDcPower" },
      { path: "navigation.position" },
    ],
    data: [],
  };
}

/** Column order in makeHistoryData fixtures */
const COL = {
  solar: 1,
  soc: 2,
  navState: 3,
  awa: 4,
  stw: 5,
  windGen: 6,
  house: 7,
  ac: 8,
  position: 9,
};

/**
 * Pushes a history tick with named fields so column order can't be misread.
 * @param {object} historyData
 * @param {number} minutes - Offset from NOON in minutes
 * @param {object} vals - { solar, soc, navState, awa, stw, windGen, house, ac, position }
 */
function pushTick(historyData, minutes, vals) {
  const row = [new Date(NOON + minutes * 60000).toISOString()];
  row[COL.solar] = vals.solar ?? null;
  row[COL.soc] = vals.soc ?? null;
  row[COL.navState] = vals.navState ?? null;
  row[COL.awa] = vals.awa ?? null;
  row[COL.stw] = vals.stw ?? null;
  row[COL.windGen] = vals.windGen ?? null;
  row[COL.house] = vals.house ?? null;
  row[COL.ac] = vals.ac ?? null;
  row[COL.position] = vals.position ?? [LON, LAT];
  historyData.data.push(row);
}

test.describe("buildCarriedState", () => {
  test("carries power/wind/stw/nav forward across silent buckets", () => {
    // History buckets where sensors publish at different intervals: the
    // wind generator reported 0 W in bucket 1 then went silent, while nav
    // state and STW also have gaps. Carried state must keep the last-known
    // value so deploy-state detection sees 0 W (stowed) not null (unknown).
    const hd = {
      values: [
        { path: "navigation.state", method: "last" },
        { path: "navigation.speedThroughWater", method: "avg" },
        { path: "electrical.generators.wind.power", method: "avg" },
      ],
      data: [
        ["t1", "moored", 0, 0],
        ["t2", null, null, null],
        ["t3", "sailing", 2.5, null],
        ["t4", null, null, null],
      ],
    };
    const columns = new Map([
      ["navigation.state", 1],
      ["navigation.speedThroughWater", 2],
      ["electrical.generators.wind.power", 3],
    ]);
    const arrayColumns = new Map();
    const generatorColumns = new Map([["wind", 3]]);
    const carried = buildCarriedState(
      hd,
      columns,
      1, // navStateColumn
      2, // stwColumn
      [], // propulsionCols
      arrayColumns,
      generatorColumns,
      null, // socColumn
      [], // houseLoadColumns
      [], // acLoadColumns
      null, // positionColumn
    );
    // navState carries forward: moored, moored, sailing, sailing
    assert.deepStrictEqual(
      carried.map((s) => s.navState),
      ["moored", "moored", "sailing", "sailing"],
    );
    // stwKnots carries forward: 0, 0, ~4.86, ~4.86
    assert.deepStrictEqual(
      carried.map((s) =>
        s.stwKnots == null ? null : Math.round(s.stwKnots * 100) / 100,
      ),
      [0, 0, 4.86, 4.86],
    );
    // generator power carries forward: 0, 0, 0, 0 (wind was silent after t1)
    assert.deepStrictEqual(
      carried.map((s) => s.generatorPower.wind),
      [0, 0, 0, 0],
    );
  });

  test("carries navigation.position forward across gaps", () => {
    const hd = {
      values: [
        { path: "navigation.state", method: "last" },
        { path: "navigation.position", method: "first" },
      ],
      data: [
        ["t1", "moored", [-159.8, -18.86]],
        ["t2", null, null],
        ["t3", "sailing", null],
        ["t4", null, [-159.81, -18.87]],
        ["t5", null, null],
      ],
    };
    const columns = new Map([
      ["navigation.state", 1],
      ["navigation.position", 2],
    ]);
    const carried = buildCarriedState(
      hd,
      columns,
      1,
      null,
      [],
      new Map(),
      new Map(),
      null,
      [],
      [],
      2,
    );
    assert.deepStrictEqual(
      carried.map((s) => s.position),
      [
        { longitude: -159.8, latitude: -18.86 },
        { longitude: -159.8, latitude: -18.86 },
        { longitude: -159.8, latitude: -18.86 },
        { longitude: -159.81, latitude: -18.87 },
        { longitude: -159.81, latitude: -18.87 },
      ],
    );
    assert.deepStrictEqual(
      carried.map((s) => s.navState),
      ["moored", "moored", "sailing", "sailing", "sailing"],
    );
  });
});

test.describe("weather fetch", () => {
  test("archive query includes wind and parses UTC timestamps", async () => {
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(String(url));
      return {
        ok: true,
        json: async () => ({
          hourly: {
            time: ["2026-08-20T22:00", "2026-08-20T23:00"],
            shortwave_radiation: [800, 750],
            cloud_cover: [null, null],
            wind_speed_10m: [27.782, 25.928], // → ~15 kn, ~14 kn
            wind_gusts_10m: [37.0, 35.0],
            wind_direction_10m: [90, 95],
          },
        }),
      };
    };

    const weather = await fetchHistoricalWeather({
      latitude: LAT,
      longitude: LON,
      from: new Date(NOON),
      to: new Date(NOON + 3600000),
      fetchImpl,
    });

    assert.match(urls[0], /wind_speed_10m/);
    assert.match(urls[0], /shortwave_radiation/);
    assert.strictEqual(weather.length, 2);
    // Naive timestamps parsed as UTC regardless of host timezone
    assert.strictEqual(
      weather[0].time.toISOString(),
      "2026-08-20T22:00:00.000Z",
    );
    // km/h → knots
    assert.ok(Math.abs(weather[0].windSpeedKnots - 15) < 0.01);
    assert.ok(Math.abs(weather[0].gustSpeedKnots - 19.98) < 0.01);
    assert.strictEqual(weather[0].windDirectionDeg, 90);
  });

  test("interpolation carries wind fields and rejects far matches", () => {
    const weather = makeWeather(NOON);
    const at = interpolateWeather(weather, new Date(NOON + 60000));
    assert.strictEqual(at.windSpeedKnots, 15);
    assert.strictEqual(at.gustSpeedKnots, 20);

    const far = interpolateWeather(weather, new Date(NOON + 5 * 3600000));
    assert.strictEqual(far.ghi, null);
    assert.strictEqual(far.windSpeedKnots, null);
  });
});

test.describe("replayHistory", () => {
  const array = {
    id: "test-array",
    powerPath: "electrical.solar.test.power",
    capacityWp: 100,
  };

  test("anchored ticks update the anchored matrix", () => {
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      pushTick(historyData, m, { solar: 50, soc: 0.5, navState: "anchored" });
    }
    const matrix = new SolarMatrix("test-array");
    const stats = replayHistory({
      matrix,
      array,
      socPath: "electrical.batteries.house.capacity.stateOfCharge",
      historyData,
      weather: makeWeather(NOON),
      latitude: LAT,
      longitude: LON,
      resolution: 300,
    });

    assert.ok(stats.dataPoints > 0);
    assert.strictEqual(stats.sailingTicks, 0);
    assert.ok(stats.binUpdates > 0);
    assert.ok(stats.totalActualWh > 0);
    assert.ok(matrix.anchored.size > 0);
    assert.strictEqual(matrix.sailing.size, 0);
  });

  test("sailing ticks with AWA update the sailing matrix", () => {
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      pushTick(historyData, m, {
        solar: 50,
        soc: 0.5,
        navState: "sailing",
        awa: 0.5,
      });
    }
    const matrix = new SolarMatrix("test-array");
    const stats = replayHistory({
      matrix,
      array,
      socPath: "electrical.batteries.house.capacity.stateOfCharge",
      historyData,
      weather: makeWeather(NOON),
      latitude: LAT,
      longitude: LON,
      resolution: 300,
    });

    assert.strictEqual(stats.sailingTicks, stats.dataPoints);
    assert.ok(stats.sailingTicks > 0);
    assert.ok(matrix.sailing.size > 0);
  });

  test("navState is inferred from STW when navigation.state is absent", () => {
    // Many vessels never report navigation.state; without inference the
    // backfill treats every tick as anchored, killing sailing solar bins
    // and hydro predictions even while STW shows the boat underway.
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      pushTick(historyData, m, {
        solar: 50,
        soc: 0.5,
        navState: null, // no explicit nav state
        awa: 0.5,
        stw: 2.57222, // 5 knots in m/s
      });
    }
    const matrix = new SolarMatrix("test-array");
    const stats = replayHistory({
      matrix,
      array,
      socPath: "electrical.batteries.house.capacity.stateOfCharge",
      historyData,
      weather: makeWeather(NOON),
      latitude: LAT,
      longitude: LON,
      resolution: 300,
    });

    // Inferred as sailing from STW >= 2 kn, so sailing bins update
    assert.strictEqual(stats.sailingTicks, stats.dataPoints);
    assert.ok(matrix.sailing.size > 0);
  });

  test("navState defaults to anchored when STW is below threshold", () => {
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      pushTick(historyData, m, {
        solar: 50,
        soc: 0.5,
        navState: null,
        stw: 0.514444, // 1 knot in m/s, below 2 kn threshold
      });
    }
    const matrix = new SolarMatrix("test-array");
    const stats = replayHistory({
      matrix,
      array,
      socPath: "electrical.batteries.house.capacity.stateOfCharge",
      historyData,
      weather: makeWeather(NOON),
      latitude: LAT,
      longitude: LON,
      resolution: 300,
    });

    // Below 2 kn → anchored, no sailing bins
    assert.strictEqual(stats.sailingTicks, 0);
    assert.strictEqual(matrix.sailing.size, 0);
  });

  test("night ticks produce no theoretical power", () => {
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      pushTick(historyData, m, { solar: 50, soc: 0.5, navState: "anchored" });
    }
    const night = Date.parse("2026-08-20T10:00:00Z"); // local midnight
    const matrix = new SolarMatrix("test-array");
    const stats = replayHistory({
      matrix,
      array,
      socPath: "electrical.batteries.house.capacity.stateOfCharge",
      historyData,
      weather: makeWeather(night),
      latitude: LAT,
      longitude: LON,
      resolution: 300,
    });
    assert.strictEqual(stats.dataPoints, 0);
  });

  test("controllerMode gate drops non-bulk ticks when controllerModePath is configured", () => {
    // Absorption/float limit panel output below the bulk maximum; the
    // learning gate must drop those ticks so they aren't mis-learned as
    // "low efficiency at this sun angle". The controllerMode path is a
    // string enum, so it must arrive via the :last aggregate.
    const modePath = "electrical.solar.test.controllerMode";
    const historyData = {
      values: [
        { path: "electrical.solar.test.power" },
        { path: "electrical.batteries.house.capacity.stateOfCharge" },
        { path: "navigation.state" },
        { path: "environment.wind.angleApparent" },
        { path: "navigation.speedThroughWater" },
        { path: "navigation.position" },
        { path: modePath },
      ],
      data: [],
    };
    // Two bulk ticks (learned) + two absorption ticks (dropped)
    const rows = [
      ["bulk", 50],
      ["bulk", 50],
      ["absorption", 20],
      ["float", 10],
    ];
    for (let i = 0; i < rows.length; i++) {
      const row = [new Date(NOON + i * 60000).toISOString()];
      row[1] = rows[i][1]; // solar
      row[2] = 0.5; // soc
      row[3] = "anchored";
      row[4] = null; // awa
      row[5] = null; // stw
      row[6] = [LON, LAT];
      row[7] = rows[i][0]; // controllerMode
      historyData.data.push(row);
    }
    const modeArray = { ...array, controllerModePath: modePath };
    const matrix = new SolarMatrix("test-array");
    const stats = replayHistory({
      matrix,
      array: modeArray,
      socPath: "electrical.batteries.house.capacity.stateOfCharge",
      historyData,
      weather: makeWeather(NOON),
      latitude: LAT,
      longitude: LON,
      resolution: 300,
    });
    assert.strictEqual(stats.dataPoints, 4, "all ticks counted");
    assert.strictEqual(stats.binUpdates, 2, "only bulk ticks learned");
    assert.strictEqual(stats.droppedTicks, 2, "non-bulk ticks dropped");
  });

  test("queryHistory appends :last to controllerMode and operationMode paths", () => {
    // String-valued paths cannot be averaged; the API returns no rows for
    // the default method. Like navigation.state, controller-mode paths
    // need the :last aggregate so enum values come through.
    let captured = null;
    const fakeFetch = async (url) => {
      captured = url.searchParams.get("paths");
      return { ok: true, json: async () => ({ values: [], data: [] }) };
    };
    queryHistory({
      baseUrl: "http://x",
      from: new Date("2026-01-01T00:00:00Z"),
      to: new Date("2026-01-02T00:00:00Z"),
      paths: [
        "electrical.solar.aftarch.controllerMode",
        "electrical.solar.flinsail.operationMode",
        "navigation.state",
        "electrical.solar.bowpanel.panelPower",
      ],
      fetchImpl: fakeFetch,
    });
    const requested = captured.split(",");
    assert.ok(
      requested.includes("electrical.solar.aftarch.controllerMode:last"),
      "controllerMode gets :last",
    );
    assert.ok(
      requested.includes("electrical.solar.flinsail.operationMode:last"),
      "operationMode gets :last",
    );
    assert.ok(
      requested.includes("navigation.state:last"),
      "navigation.state keeps :last",
    );
    assert.ok(
      requested.includes("electrical.solar.bowpanel.panelPower"),
      "numeric path is left untouched",
    );
  });
});

test.describe("replayGenerators", () => {
  test("wind generator prediction uses archive wind through the curve", () => {
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      pushTick(historyData, m, {
        solar: 0,
        soc: 0.5,
        navState: "anchored",
        windGen: 10,
      });
    }
    const results = replayGenerators({
      generators: [
        {
          id: "windgen",
          type: "wind",
          deployable: true,
          powerPath: "electrical.dcsource.wind.power",
          curve: [
            { speed: 5, watts: 5 },
            { speed: 10, watts: 15 },
            { speed: 15, watts: 55 },
            { speed: 20, watts: 140 },
          ],
        },
      ],
      historyData,
      weather: makeWeather(NOON), // 15 kn
      resolution: 300,
    });

    assert.strictEqual(results.length, 1);
    const r = results[0];
    assert.strictEqual(r.id, "windgen");
    assert.strictEqual(r.dataPoints, 6);
    // 6 ticks × 5 min at 55 W → 27.5 Wh → 28 rounded
    assert.ok(
      Math.abs(r.totalPredictedWh - 28) <= 1,
      `got ${r.totalPredictedWh}`,
    );
  });

  test("wind generator stows at moored when deployableAtMoored is false", () => {
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      pushTick(historyData, m, {
        solar: 0,
        soc: 0.5,
        navState: "moored",
        windGen: 0,
      });
    }
    const gen = {
      id: "windgen",
      type: "wind",
      deployable: true,
      deployableAtMoored: false,
      powerPath: "electrical.dcsource.wind.power",
      curve: [
        { speed: 5, watts: 5 },
        { speed: 10, watts: 15 },
        { speed: 15, watts: 55 },
      ],
    };
    const results = replayGenerators({
      generators: [gen],
      historyData,
      weather: makeWeather(NOON), // 15 kn
      resolution: 300,
    });
    // Moored + deployableAtMoored:false → stowed → 0 Wh
    assert.strictEqual(results[0].totalPredictedWh, 0);
  });

  test("wind generator deploys at moored when deployableAtMoored is true (default)", () => {
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      pushTick(historyData, m, {
        solar: 0,
        soc: 0.5,
        navState: "moored",
        windGen: 10,
      });
    }
    const gen = {
      id: "windgen",
      type: "wind",
      deployable: true,
      // deployableAtMoored omitted → default true
      powerPath: "electrical.dcsource.wind.power",
      curve: [
        { speed: 5, watts: 5 },
        { speed: 10, watts: 15 },
        { speed: 15, watts: 55 },
      ],
    };
    const results = replayGenerators({
      generators: [gen],
      historyData,
      weather: makeWeather(NOON),
      resolution: 300,
    });
    // Moored + default deployableAtMoored → deployed → 55 W × 6 ticks × 5min
    assert.ok(results[0].totalPredictedWh > 0);
  });

  test("navigation.state carries forward across gaps in backfill replay", () => {
    // First tick is explicitly moored; subsequent ticks have no nav state
    // and STW=0 (which would otherwise infer "anchored"). Carry-forward
    // must keep the wind generator stowed (deployableAtMoored:false) for
    // the whole run instead of flipping to anchored→deployed at the gaps.
    const historyData = makeHistoryData();
    pushTick(historyData, 0, {
      solar: 0,
      soc: 0.5,
      navState: "moored",
      windGen: 0,
      stw: 0,
    });
    for (let m = 5; m < 30; m += 5) {
      pushTick(historyData, m, {
        solar: 0,
        soc: 0.5,
        navState: null, // gap: should carry "moored" forward
        windGen: 0,
        stw: 0,
      });
    }
    const gen = {
      id: "windgen",
      type: "wind",
      deployable: true,
      deployableAtMoored: false,
      powerPath: "electrical.dcsource.wind.power",
      curve: [
        { speed: 5, watts: 5 },
        { speed: 10, watts: 15 },
        { speed: 15, watts: 55 },
      ],
    };
    const results = replayGenerators({
      generators: [gen],
      historyData,
      weather: makeWeather(NOON), // 15 kn — enough to deploy if at anchor
      resolution: 300,
    });
    // Carried moored → stowed for every tick → 0 Wh. Without carry-forward
    // the gaps would infer anchored and produce >0 Wh.
    assert.strictEqual(results[0].totalPredictedWh, 0);
  });

  test("hydro generator requires sailing and speed", () => {
    const historyData = makeHistoryData();
    for (let m = 0; m < 30; m += 5) {
      // stw column = 4 m/s ≈ 7.8 kn (above min)
      pushTick(historyData, m, { stw: 4, soc: 0.5, navState: "anchored" });
    }
    const results = replayGenerators({
      generators: [
        {
          id: "hydrogen",
          type: "hydro",
          deployable: true,
          powerPath: "electrical.dcsource.wind.power",
          curve: [
            { speed: 4, watts: 24 },
            { speed: 5, watts: 48 },
          ],
        },
      ],
      historyData,
      weather: makeWeather(NOON),
      resolution: 300,
    });
    // Not sailing → engine predicts stowed → 0
    assert.strictEqual(results[0].totalPredictedWh, 0);
  });
});

test.describe("replayLoadProfile", () => {
  test("replays history into the sun-phase bins so getLoad returns a value", () => {
    // Noon ticks across 4 distinct UTC days, anchored, with DC + AC load.
    // The fixture position is local noon, so every tick classifies as DAY.
    const historyData = makeHistoryData();
    for (let day = 0; day < 4; day++) {
      const t = NOON + day * 24 * 3600000;
      const row = [new Date(t).toISOString()];
      row[COL.soc] = 0.5;
      row[COL.navState] = "anchored";
      row[COL.house] = 60;
      row[COL.ac] = 40;
      row[COL.position] = [LON, LAT];
      historyData.data.push(row);
    }

    const loadProfile = new LoadProfile({
      config: { minDaysPerBin: 3 },
      getSelfPath: () => undefined,
      app: undefined,
    });
    const stats = replayLoadProfile({
      loadProfile,
      historyData,
      resolution: 300,
    });

    assert.strictEqual(stats.dataPoints, 4);
    assert.strictEqual(stats.ingested, 4);
    assert.strictEqual(stats.gated, 0);
    // The at-rest:day bin is now past the 3-day gate
    const load = loadProfile.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.ok(load, "getLoad should return a value after replay");
    assert.ok(load.dcWh > 0);
    assert.ok(load.acWh > 0);
    assert.strictEqual(loadProfile.learnedBins().length, 1);
  });

  test("engine-running ticks are gated out", () => {
    const historyData = makeHistoryData();
    // propulsion.main.state = started on every tick
    historyData.values.push({ path: "propulsion.main.state" });
    // Re-point columns: add propulsion column after position
    const propCol = COL.position + 1;
    for (let day = 0; day < 4; day++) {
      const t = NOON + day * 24 * 3600000;
      const row = [new Date(t).toISOString()];
      row[COL.soc] = 0.5;
      row[COL.navState] = "anchored";
      row[COL.house] = 60;
      row[COL.position] = [LON, LAT];
      row[propCol] = "started";
      historyData.data.push(row);
    }

    const loadProfile = new LoadProfile({
      config: { minDaysPerBin: 1 },
      getSelfPath: () => undefined,
      app: undefined,
    });
    const stats = replayLoadProfile({
      loadProfile,
      historyData,
      resolution: 300,
    });

    // All ticks gated as engine-running, nothing ingested
    assert.strictEqual(stats.ingested, 0);
    assert.strictEqual(stats.gated, 4);
    assert.strictEqual(loadProfile.learnedBins().length, 0);
  });

  test("adds uncounted wind/hydro charging back to reconstruct gross load", () => {
    // dcPower = shunt + solar. Wind charging flows through the shunt but is
    // NOT added back by Venus, so a tick with dcPower=-50 and wind=60 should
    // ingest gross=10W, not -50 (clamped to 0).
    const historyData = makeHistoryData();
    for (let day = 0; day < 4; day++) {
      const t = NOON + day * 24 * 3600000;
      const row = [new Date(t).toISOString()];
      row[COL.soc] = 0.5;
      row[COL.navState] = "anchored";
      row[COL.windGen] = 60;
      row[COL.house] = -50;
      row[COL.position] = [LON, LAT];
      historyData.data.push(row);
    }

    const loadProfile = new LoadProfile({
      config: { minDaysPerBin: 3 },
      getSelfPath: () => undefined,
      app: undefined,
    });
    const stats = replayLoadProfile({
      loadProfile,
      historyData,
      resolution: 300,
      uncountedChargingPaths: ["electrical.dcsource.wind.power"],
    });

    assert.strictEqual(stats.ingested, 4);
    assert.strictEqual(stats.gated, 0);
    const load = loadProfile.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.ok(load, "getLoad should return a value after replay");
    // Gross = -50 + 60 = 10W. EMA seeded at 10 and unchanged (all samples 10).
    assert.ok(
      load.dcWh > 0 && load.dcWh <= 11,
      `expected gross ~10W, got ${load.dcWh}`,
    );
  });

  test("without uncountedChargingPaths, negative dcPower clamps to 0", () => {
    // Same ticks but no wind path passed: gross = max(0, -50) = 0W.
    const historyData = makeHistoryData();
    for (let day = 0; day < 4; day++) {
      const t = NOON + day * 24 * 3600000;
      const row = [new Date(t).toISOString()];
      row[COL.soc] = 0.5;
      row[COL.navState] = "anchored";
      row[COL.windGen] = 60;
      row[COL.house] = -50;
      row[COL.position] = [LON, LAT];
      historyData.data.push(row);
    }

    const loadProfile = new LoadProfile({
      config: { minDaysPerBin: 3 },
      getSelfPath: () => undefined,
      app: undefined,
    });
    const stats = replayLoadProfile({
      loadProfile,
      historyData,
      resolution: 300,
    });

    assert.strictEqual(stats.ingested, 4);
    const load = loadProfile.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.ok(load, "getLoad should return a value");
    assert.ok(load.dcWh <= 1, `expected ~0W, got ${load.dcWh}`);
  });

  test("sums configured AC inverter paths instead of the Venus default", () => {
    // The AC consumption path is boat-specific (not every inverter is on
    // VE.Bus): configured paths are summed per tick, and the default
    // vebusDcPower column is ignored when paths are overridden.
    const historyData = {
      values: [
        { path: "electrical.venus.dcPower" },
        { path: "electrical.venus.vebusDcPower" },
        { path: "electrical.inverters.main.acPower" },
        { path: "electrical.inverters.aux.acPower" },
        { path: "navigation.state" },
        { path: "navigation.position" },
      ],
      data: [],
    };
    // dc 1 (column 1), vebus 2, main inverter 3, aux inverter 4
    for (let day = 0; day < 4; day++) {
      const t = NOON + day * 24 * 3600000;
      historyData.data.push([
        new Date(t).toISOString(),
        10,
        999,
        80,
        40,
        "anchored",
        [LON, LAT],
      ]);
    }

    const loadProfile = new LoadProfile({
      config: { minDaysPerBin: 3 },
      getSelfPath: () => undefined,
      app: undefined,
    });
    const stats = replayLoadProfile({
      loadProfile,
      historyData,
      resolution: 300,
      acPowerPaths: [
        "electrical.inverters.main.acPower",
        "electrical.inverters.aux.acPower",
      ],
    });

    assert.strictEqual(stats.ingested, 4);
    const load = loadProfile.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.ok(load, "getLoad should return a value after replay");
    assert.strictEqual(
      load.acWh,
      120,
      `AC load should sum 80+40 from the configured paths, got ${load.acWh}`,
    );
    assert.strictEqual(load.dcWh, 10);
  });

  test("sums configured DC house load paths instead of the Venus default", () => {
    // The DC house load path is boat-specific (no Venus device on non-Victron
    // installs, issue #7): configured paths are summed per tick, and the
    // default Venus dcPower column is ignored when paths are overridden.
    const historyData = {
      values: [
        { path: "electrical.dc.house.power" },
        { path: "electrical.dc.fridge.power" },
        { path: "electrical.venus.dcPower" },
        { path: "electrical.venus.vebusDcPower" },
        { path: "navigation.state" },
        { path: "navigation.position" },
      ],
      data: [],
    };
    // dc house 1 (column 1), fridge 2, venus 999, vebus 0
    for (let day = 0; day < 4; day++) {
      const t = NOON + day * 24 * 3600000;
      historyData.data.push([
        new Date(t).toISOString(),
        45,
        25,
        999,
        0,
        "anchored",
        [LON, LAT],
      ]);
    }

    const loadProfile = new LoadProfile({
      config: { minDaysPerBin: 3 },
      getSelfPath: () => undefined,
      app: undefined,
    });
    const stats = replayLoadProfile({
      loadProfile,
      historyData,
      resolution: 300,
      houseLoadPaths: [
        "electrical.dc.house.power",
        "electrical.dc.fridge.power",
      ],
    });

    assert.strictEqual(stats.ingested, 4);
    const load = loadProfile.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.ok(load, "getLoad should return a value after replay");
    assert.strictEqual(
      load.dcWh,
      70,
      `DC load should sum 45+25 from the configured paths, got ${load.dcWh}`,
    );
  });
});

test.describe("recordings gap-fill", () => {
  test("replayed ticks skip timestamps near live samples", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-gap-"));
    const store = openStore(dataDir);
    try {
      // Live sample at noon sharp
      await store.recordSample({
        timestamp: new Date(NOON),
        arrays: { live: 1 },
        generators: {},
        soc: 0.5,
        houseLoadW: 50,
        windSpeedKnots: 5,
        navState: "anchored",
        position: null,
      });

      const historyData = makeHistoryData();
      for (let m = -10; m <= 10; m += 5) {
        pushTick(historyData, m, { solar: 50, soc: 0.5, navState: "anchored" });
      }

      const written = await backfillSamples({
        app: { debug() {} },
        store,
        historyData,
        weather: makeWeather(NOON),
        arrays: [
          {
            id: "test-array",
            powerPath: "electrical.solar.test.power",
          },
        ],
        generators: [],
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
      });

      // 5 ticks, but the one at noon (±2.5 min) is a live sample
      assert.strictEqual(written, 4);

      const samples = await store.getRecords(
        "sample",
        new Date(NOON - 3600000),
        new Date(NOON + 3600000),
      );
      assert.strictEqual(samples.length, 5);
      // The noon bucket keeps the live sample (arrays: {live: 1}), not a replayed one
      const noon = samples.find(
        (s) => Math.abs(Date.parse(s.timestamp) - NOON) < 60000,
      );
      assert.deepStrictEqual(noon.arrays, { live: 1 });
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("recorded house load sums the configured DC and AC paths", async () => {
    // The recorder's house load is the same total the load profile learns
    // from (issue #7): the configured DC house load paths plus the AC
    // (inverter) paths, so recorded consumption includes inverter draw.
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-houseload-"));
    const store = openStore(dataDir);
    try {
      const historyData = {
        values: [
          { path: "electrical.solar.test.power" },
          { path: "electrical.batteries.house.capacity.stateOfCharge" },
          { path: "navigation.state" },
          { path: "environment.wind.angleApparent" },
          { path: "navigation.speedThroughWater" },
          { path: "electrical.dcsource.wind.power" },
          { path: "electrical.dc.house.power" },
          { path: "electrical.inverters.main.acPower" },
          { path: "navigation.position" },
        ],
        data: [],
      };
      // Column order matches values: solar 1, soc 2, navState 3, awa 4,
      // stw 5, windGen 6, DC house 7, inverter AC 8, position 9
      for (let m = -10; m <= 10; m += 5) {
        historyData.data.push([
          new Date(NOON + m * 60000).toISOString(),
          0,
          0.5,
          "anchored",
          null,
          null,
          0,
          45,
          30,
          [LON, LAT],
        ]);
      }

      const written = await backfillSamples({
        app: { debug() {} },
        store,
        historyData,
        weather: makeWeather(NOON),
        arrays: [
          {
            id: "test-array",
            powerPath: "electrical.solar.test.power",
          },
        ],
        generators: [],
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
        houseLoadPaths: ["electrical.dc.house.power"],
        acPowerPaths: ["electrical.inverters.main.acPower"],
      });

      assert.strictEqual(written, 5);
      const samples = await store.getRecords(
        "sample",
        new Date(NOON - 3600000),
        new Date(NOON + 3600000),
      );
      assert.strictEqual(samples.length, 5);
      for (const s of samples) {
        assert.strictEqual(
          s.houseLoadW,
          75,
          `houseLoadW should be DC 45 + AC 30, got ${s.houseLoadW}`,
        );
      }
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("backfilled wind stow waits for sustained zero-power evidence", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-stow-"));
    const store = openStore(dataDir);
    try {
      const historyData = makeHistoryData();
      // 45 min of 5-min ticks: 0 W with 15 kn archive wind throughout
      // (confirm threshold 7.5 kn) — the streak spans 30 min only from the
      // tick 30 min after the first, so earlier ticks hold unknown.
      for (let m = -40; m <= 0; m += 5) {
        pushTick(historyData, m, {
          solar: 0,
          soc: 0.6,
          navState: "anchored",
          windGen: 0,
        });
      }
      await backfillSamples({
        app: { debug() {} },
        store,
        historyData,
        weather: makeWeather(NOON),
        arrays: [],
        generators: [
          {
            id: "windgen",
            type: "wind",
            deployable: true,
            powerPath: "electrical.dcsource.wind.power",
            startupSpeedKnots: 5,
          },
        ],
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
        from: new Date(NOON - 45 * 60000),
        to: new Date(NOON + 60000),
      });

      const samples = await store.getRecords(
        "sample",
        new Date(NOON - 45 * 60000),
        new Date(NOON + 60000),
      );
      const byMinute = new Map(
        samples.map((s) => [
          Math.round((Date.parse(s.timestamp) - NOON) / 60000),
          s.deployStates?.windgen ?? null,
        ]),
      );
      for (let m = -40; m <= -15; m += 5) {
        assert.strictEqual(
          byMinute.get(m),
          null,
          `tick ${m} min: zero not yet sustained must stay unknown`,
        );
      }
      for (let m = -10; m <= 0; m += 5) {
        assert.strictEqual(
          byMinute.get(m),
          "stowed",
          `tick ${m} min: 30 min of sustained 0 W above confirm must stow`,
        );
      }
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("backfilled wind stow resets when the generator produces mid-trail", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-stow2-"));
    const store = openStore(dataDir);
    try {
      const historyData = makeHistoryData();
      for (let m = -40; m <= 0; m += 5) {
        // A gust produces at −20 min: the streak restarts after it, so no
        // tick ever reaches a sustained 30-min zero trail.
        pushTick(historyData, m, {
          solar: 0,
          soc: 0.6,
          navState: "anchored",
          windGen: m === -20 ? 20 : 0,
        });
      }
      await backfillSamples({
        app: { debug() {} },
        store,
        historyData,
        weather: makeWeather(NOON),
        arrays: [],
        generators: [
          {
            id: "windgen",
            type: "wind",
            deployable: true,
            powerPath: "electrical.dcsource.wind.power",
            startupSpeedKnots: 5,
          },
        ],
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
        from: new Date(NOON - 45 * 60000),
        to: new Date(NOON + 60000),
      });

      const samples = await store.getRecords(
        "sample",
        new Date(NOON - 45 * 60000),
        new Date(NOON + 60000),
      );
      const byMinute = new Map(
        samples.map((s) => [
          Math.round((Date.parse(s.timestamp) - NOON) / 60000),
          s.deployStates?.windgen ?? null,
        ]),
      );
      assert.strictEqual(byMinute.get(-20), "deployed");
      for (let m = -40; m <= -25; m += 5) {
        assert.strictEqual(
          byMinute.get(m),
          null,
          `tick ${m} min: zero not yet sustained must stay unknown`,
        );
      }
      for (let m = -15; m <= 0; m += 5) {
        assert.strictEqual(
          byMinute.get(m),
          "deployed",
          `tick ${m} min: the mid-trail production reset the streak and the hysteresis holds deployed`,
        );
      }
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("writes controllerModes and awaRad into gap-filled samples", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-fields-"));
    const store = openStore(dataDir);
    try {
      const modePath = "electrical.solar.test.controllerMode";
      const historyData = {
        values: [
          { path: "electrical.solar.test.power" },
          { path: "electrical.batteries.house.capacity.stateOfCharge" },
          { path: "navigation.state" },
          { path: "environment.wind.angleApparent" },
          { path: "navigation.speedThroughWater" },
          { path: "navigation.position" },
          { path: modePath },
        ],
        data: [],
      };
      for (let m = 0; m < 15; m += 5) {
        const row = [new Date(NOON + m * 60000).toISOString()];
        row[1] = 50; // solar
        row[2] = 0.5; // soc
        row[3] = "sailing";
        row[4] = 0.9; // awa (radians)
        row[5] = null; // stw
        row[6] = [LON, LAT];
        row[7] = "bulk"; // controllerMode
        historyData.data.push(row);
      }

      const written = await backfillSamples({
        app: { debug() {} },
        store,
        historyData,
        weather: makeWeather(NOON),
        arrays: [
          {
            id: "test-array",
            powerPath: "electrical.solar.test.power",
            controllerModePath: modePath,
          },
        ],
        generators: [],
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
      });
      assert.strictEqual(written, 3);
      const samples = await store.getRecords(
        "sample",
        new Date(NOON - 3600000),
        new Date(NOON + 3600000),
      );
      assert.strictEqual(samples.length, 3);
      for (const s of samples) {
        assert.deepStrictEqual(s.controllerModes, { "test-array": "bulk" });
        assert.strictEqual(s.awaRad, 0.9);
      }
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

test.describe("populateFromHistory", () => {
  async function testPopulate(houseLoadIncludesCharging) {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-pop-"));
    const store = openStore(dataDir);
    try {
      const config = {
        houseLoadIncludesCharging,
        battery: {
          socPath: "electrical.batteries.house.capacity.stateOfCharge",
        },
        solarArrays: [
          {
            id: "test-array",
            powerPath: "electrical.solar.test.power",
            capacityWp: 100,
          },
        ],
        mechanicalGenerators: [
          {
            id: "windgen",
            type: "wind",
            powerPath: "electrical.dcsource.wind.power",
            manufacturerCurve: "5,5,15,55,20,140",
          },
        ],
      };

      const historyData = makeHistoryData();
      for (let m = 0; m < 30; m += 5) {
        // solar 50 W, wind gen 20 W actual, 60 W house load
        pushTick(historyData, m, {
          solar: 50,
          soc: 0.5,
          navState: "anchored",
          windGen: 20,
          house: 60,
        });
      }

      const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes("/history/values")) {
          return { ok: true, json: async () => historyData };
        }
        if (u.includes("/history/paths")) {
          return { ok: true, json: async () => ["propulsion.main.state"] };
        }
        if (u.includes("archive-api")) {
          return {
            ok: true,
            json: async () => ({
              hourly: {
                time: ["2026-08-20T22:00"],
                shortwave_radiation: [800],
                cloud_cover: [null],
                wind_speed_10m: [27.782], // → ~15 kn
                wind_gusts_10m: [37],
                wind_direction_10m: [90],
              },
            }),
          };
        }
        throw new Error(`unexpected url ${u}`);
      };

      const result = await populateFromHistory({
        config,
        baseUrl: "http://localhost:3000",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
        latitude: LAT,
        longitude: LON,
        dataDir,
        store,
        resolution: 300,
        fetchImpl,
      });

      // Solar matrix learned
      assert.strictEqual(result.arrays.length, 1);
      assert.ok(result.arrays[0].binUpdates > 0);
      // Matrix persisted to data dir
      const matrixFile = path.join(dataDir, "solar-matrix-test-array.json");
      const persisted = JSON.parse(await fs.readFile(matrixFile, "utf8"));
      assert.ok(
        persisted.anchored && Object.keys(persisted.anchored).length > 0,
      );

      // Generator replayed with validation stats
      assert.strictEqual(result.generators.length, 1);
      assert.strictEqual(result.generators[0].id, "windgen");
      assert.ok(result.generators[0].totalPredictedWh > 0);

      // Samples gap-filled into recordings
      assert.strictEqual(result.samplesWritten, 6);
      const samples = await store.getRecords(
        "sample",
        new Date(NOON - 3600000),
        new Date(NOON + 3600000),
      );
      assert.strictEqual(samples.length, 6);
      assert.ok(Math.abs(samples[0].windSpeedKnots - 15) < 0.1);
      // Solar power recorded into the sample's arrays map
      assert.strictEqual(samples[0].arrays["test-array"], 50);

      // Load profile replayed and persisted
      assert.ok(
        result.loadProfile,
        "populate should report load-profile stats",
      );
      assert.strictEqual(result.loadProfile.seeded, false);
      assert.ok(result.loadProfile.ingested > 0);
      const lpFile = path.join(dataDir, "load-profile.json");
      const persistedLp = JSON.parse(await fs.readFile(lpFile, "utf8"));
      for (const bin of Object.values(persistedLp.bins)) {
        assert.strictEqual(bin.dcEma, houseLoadIncludesCharging ? 60 : 80);
      }
      assert.ok(
        Object.keys(persistedLp.bins).length > 0,
        "load-profile.json should contain learned bins",
      );
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  }

  for (const includesCharging of [undefined, false, true]) {
    test(`full flow with calculated DC load: ${includesCharging}`, () =>
      testPopulate(includesCharging));
  }

  test("fresh: true wipes existing matrices and rebuilds from scratch", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-fresh-"));
    const store = openStore(dataDir);
    try {
      const config = {
        battery: {
          socPath: "electrical.batteries.house.capacity.stateOfCharge",
        },
        solarArrays: [
          {
            id: "test-array",
            powerPath: "electrical.solar.test.power",
            capacityWp: 100,
          },
        ],
        mechanicalGenerators: [],
      };

      const historyData = makeHistoryData();
      for (let m = 0; m < 30; m += 5) {
        pushTick(historyData, m, { solar: 50, soc: 0.5, navState: "anchored" });
      }

      const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes("/history/values")) {
          return { ok: true, json: async () => historyData };
        }
        if (u.includes("/history/paths")) {
          return { ok: true, json: async () => [] };
        }
        if (u.includes("archive-api")) {
          return {
            ok: true,
            json: async () => ({
              hourly: {
                time: ["2026-08-20T22:00"],
                shortwave_radiation: [800],
                cloud_cover: [null],
                wind_speed_10m: [27.782],
                wind_gusts_10m: [37],
                wind_direction_10m: [90],
              },
            }),
          };
        }
        throw new Error(`unexpected url ${u}`);
      };

      // First run: seeds a matrix from scratch
      await populateFromHistory({
        config,
        baseUrl: "http://localhost:3000",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
        latitude: LAT,
        longitude: LON,
        dataDir,
        store,
        resolution: 300,
        fetchImpl,
      });
      const matrixFile = path.join(dataDir, "solar-matrix-test-array.json");
      const firstRun = JSON.parse(await fs.readFile(matrixFile, "utf8"));
      const firstBinCount = Object.keys(firstRun.anchored).length;
      assert.ok(firstBinCount > 0);

      // Second run with fresh: true wipes and rebuilds — same data, same bins
      const result2 = await populateFromHistory({
        config,
        baseUrl: "http://localhost:3000",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
        latitude: LAT,
        longitude: LON,
        dataDir,
        store,
        fresh: true,
        resolution: 300,
        fetchImpl,
      });
      assert.strictEqual(result2.arrays[0].seeded, false);
      const secondRun = JSON.parse(await fs.readFile(matrixFile, "utf8"));
      // Rebuilt from scratch: same bin count, not double-applied
      assert.strictEqual(Object.keys(secondRun.anchored).length, firstBinCount);
      // Values should be identical (same input, fresh EMA from default)
      const firstVal = Object.values(firstRun.anchored)[0];
      const secondVal = Object.values(secondRun.anchored)[0];
      assert.ok(Math.abs(firstVal - secondVal) < 0.001);
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("queries and replays the configured AC power paths", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-acpath-"));
    const store = openStore(dataDir);
    try {
      const config = {
        battery: {
          socPath: "electrical.batteries.house.capacity.stateOfCharge",
        },
        solarArrays: [],
        mechanicalGenerators: [],
        acPowerPaths: ["electrical.inverters.main.acPower"],
      };

      // DC house load + custom inverter path (no vebus column at all —
      // this boat's primary inverter is not on VE.Bus)
      const historyData = {
        values: [
          { path: "electrical.venus.dcPower" },
          { path: "electrical.inverters.main.acPower" },
          { path: "navigation.state" },
          { path: "navigation.position" },
        ],
        data: [],
      };
      for (let day = 0; day < 4; day++) {
        const t = NOON + day * 24 * 3600000;
        historyData.data.push([
          new Date(t).toISOString(),
          10,
          120,
          "anchored",
          [LON, LAT],
        ]);
      }

      /** @type {string[]} */
      let queriedPaths = [];
      const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes("/history/values")) {
          queriedPaths = decodeURIComponent(
            new URL(u).searchParams.get("paths") || "",
          )
            .split(",")
            .filter(Boolean);
          return { ok: true, json: async () => historyData };
        }
        if (u.includes("/history/paths")) {
          return { ok: true, json: async () => [] };
        }
        throw new Error(`unexpected url ${u}`);
      };

      const result = await populateFromHistory({
        config,
        baseUrl: "http://localhost:3000",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
        latitude: LAT,
        longitude: LON,
        dataDir,
        store,
        resolution: 300,
        fetchImpl,
      });

      // The configured inverter path is queried; the hardcoded Venus
      // acPower path and the VE.Bus default are not
      assert.ok(
        queriedPaths.includes("electrical.inverters.main.acPower"),
        `query should include the configured AC path, got ${queriedPaths.join(",")}`,
      );
      assert.ok(!queriedPaths.includes("electrical.venus.acPower"));
      assert.ok(!queriedPaths.includes("electrical.venus.vebusDcPower"));

      // ...and its load flows into the AC bins of the persisted profile
      assert.ok(result.loadProfile.ingested > 0);
      const persistedLp = JSON.parse(
        await fs.readFile(path.join(dataDir, "load-profile.json"), "utf8"),
      );
      const bins = Object.values(persistedLp.bins);
      assert.ok(
        bins.some((b) => b.acEma === 120),
        `a bin should learn AC 120W from the inverter path, got ${JSON.stringify(persistedLp.bins)}`,
      );
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

test.describe("auth headers", () => {
  test("SIGNALK_TOKEN env becomes a bearer header", () => {
    const saved = process.env.SIGNALK_TOKEN;
    process.env.SIGNALK_TOKEN = "test-token";
    try {
      assert.deepStrictEqual(historyHeaders(), {
        Accept: "application/json",
        Authorization: "Bearer test-token",
      });
      assert.deepStrictEqual(historyHeaders("other"), {
        Accept: "application/json",
        Authorization: "Bearer other",
      });
    } finally {
      if (saved == null) {
        delete process.env.SIGNALK_TOKEN;
      } else {
        process.env.SIGNALK_TOKEN = saved;
      }
    }
  });
});

test.describe("queryHistory", () => {
  test("textual .state paths get :last method, numeric paths stay default", async () => {
    let capturedUrl;
    const fakeFetch = async (input) => {
      capturedUrl = new URL(input);
      return {
        ok: true,
        json: async () => ({
          values: [
            { path: "navigation.state", method: "last" },
            { path: "propulsion.main.state", method: "last" },
            { path: "navigation.speedThroughWater", method: "average" },
          ],
          data: [],
        }),
      };
    };
    await queryHistory({
      baseUrl: "http://example.test",
      from: new Date("2026-08-15T00:00:00Z"),
      to: new Date("2026-08-15T23:59:59Z"),
      paths: [
        "navigation.state",
        "propulsion.main.state",
        "navigation.speedThroughWater",
      ],
      fetchImpl: fakeFetch,
    });
    const pathsParam = capturedUrl.searchParams.get("paths");
    assert.ok(
      pathsParam.includes("navigation.state:last"),
      "navigation.state must get :last",
    );
    assert.ok(
      pathsParam.includes("propulsion.main.state:last"),
      "propulsion state must get :last",
    );
    assert.ok(
      !pathsParam.includes("speedThroughWater:last"),
      "numeric path must not get :last",
    );
  });
});

test.describe("replayWindProtection", () => {
  test("learns speed + gust factors from at-rest history (gust = speed max)", () => {
    // There is no environment.wind.gust sensor; the measured gust is the
    // max of true wind speed over the bucket (History API :max).
    const historyData = {
      values: [
        { path: "navigation.state", method: "last" },
        { path: "navigation.speedThroughWater" },
        { path: "environment.wind.speedTrue" },
        { path: "environment.wind.speedTrue", method: "max" },
        { path: "navigation.position" },
      ],
      data: [],
    };
    // Columns: 0=ts, 1=navState, 2=stw, 3=speedTrue(avg, m/s), 4=speedTrue:max, 5=position
    // Dwell 15 min: first qualifying tick is at +15 min.
    // True wind 4 m/s (~7.77 kn) measured, forecast 15 kn → speed factor < 1.
    // Max over bucket 6 m/s (~11.66 kn) vs forecast gust 20 kn → gust factor < 1.
    const pushTick = (minutes, { speedMs, gustMs }) => {
      historyData.data.push([
        new Date(NOON + minutes * 60000).toISOString(),
        "anchored",
        0,
        speedMs,
        gustMs,
        [LON, LAT],
      ]);
    };
    for (const m of [0, 5, 10, 15, 20, 25]) {
      pushTick(m, { speedMs: 4, gustMs: 6 });
    }

    const weather = makeWeather(NOON);
    const { WindProtectionStore } = require("../plugin/wind-protection.js");
    const store = new WindProtectionStore({ alpha: 0.5, maxPlaces: 10 });
    const stats = replayWindProtection({
      store,
      config: { windProtection: { enabled: true, dwellMinutes: 15 } },
      historyData,
      weather,
      resolution: 300,
    });

    // The drop bucket (0 min, transition into at-rest) resolves the place
    // and is skipped; 5/10 min are dwell-skipped; 15/20/25 min learn.
    assert.ok(stats.samples >= 1, `expected samples, got ${stats.samples}`);
    assert.ok(
      stats.skippedDwell >= 2,
      `expected dwell skips, got ${stats.skippedDwell}`,
    );
    assert.ok(store.sizePlaces === 1);
    assert.ok(store.sizeSpeed >= 1);
    assert.ok(store.sizeGust >= 1);
    // Forecast wind from the east (90°) → sector 2 (E)
    const factors = store.getFactors(store.placeLru[0], 2, false);
    assert.ok(factors.speed < 1, `speed factor ${factors.speed} should be < 1`);
    assert.ok(factors.gust < 1, `gust factor ${factors.gust} should be < 1`);
  });

  test("skips under-way ticks and resets the dwell window", () => {
    const historyData = {
      values: [
        { path: "navigation.state", method: "last" },
        { path: "navigation.speedThroughWater" },
        { path: "environment.wind.speedTrue" },
        { path: "navigation.position" },
      ],
      data: [],
    };
    const pushTick = (minutes, navState, speedMs) => {
      historyData.data.push([
        new Date(NOON + minutes * 60000).toISOString(),
        navState,
        navState === "sailing" ? 3 : 0,
        speedMs,
        [LON, LAT],
      ]);
    };
    // Anchored 0..20 (dwell at 15+), then sailing, then anchored again
    for (const m of [0, 5, 10, 15, 20]) pushTick(m, "anchored", 4);
    pushTick(25, "sailing", 6);
    for (const m of [30, 35, 40, 45, 50]) pushTick(m, "anchored", 4);

    const weather = makeWeather(NOON);
    const { WindProtectionStore } = require("../plugin/wind-protection.js");
    const store = new WindProtectionStore({ alpha: 0.5, maxPlaces: 10 });
    const stats = replayWindProtection({
      store,
      config: { windProtection: { enabled: true, dwellMinutes: 15 } },
      historyData,
      weather,
      resolution: 300,
    });

    assert.ok(stats.skippedUnderway >= 1, "sailing tick skipped");
    // The second anchored window must dwell again before learning
    assert.ok(
      stats.samples < 6,
      `second window should dwell-skip early ticks, samples=${stats.samples}`,
    );
  });

  test("a relocation within a moored session restarts dwell", () => {
    // Real scenario from 2026-08-17: the nav state flipped to "moored" while
    // the boat was still at the approach position, then it moved ~1.5 km to
    // the slip 30 min later — all within one continuous "moored" state.
    // The replay must treat these as two distinct anchorages (the 1.5 km
    // jump exceeds the match radius) and restart the dwell window at the
    // slip, so learning happens at the slip, not the approach.
    const historyData = {
      values: [
        { path: "navigation.state", method: "last" },
        { path: "navigation.speedThroughWater" },
        { path: "environment.wind.speedTrue" },
        { path: "navigation.position" },
      ],
      data: [],
    };
    const approach = [-159.8090204, -18.8528303]; // [lon, lat]
    const slip = [-159.8000228, -18.8638846];
    // 0..25 min at the approach (moored), 30+ min at the slip (moored)
    const pushTick = (minutes, pos, speedMs) => {
      historyData.data.push([
        new Date(NOON + minutes * 60000).toISOString(),
        "moored",
        0,
        speedMs,
        pos,
      ]);
    };
    for (const m of [0, 5, 10, 15, 20, 25]) pushTick(m, approach, 4);
    for (const m of [30, 35, 40, 45, 50, 55]) pushTick(m, slip, 4);

    const weather = makeWeather(NOON);
    const { WindProtectionStore } = require("../plugin/wind-protection.js");
    const store = new WindProtectionStore({ alpha: 0.5, maxPlaces: 10 });
    const stats = replayWindProtection({
      store,
      config: { windProtection: { enabled: true, dwellMinutes: 15 } },
      historyData,
      weather,
      resolution: 300,
    });

    // Two distinct anchorages registered (approach + slip)
    assert.strictEqual(
      store.anchorages.size,
      2,
      "approach and slip should be separate anchorages",
    );
    // Learning happens at the slip (the approach never dwells long enough
    // before the relocation, and even if it did, it's a different place)
    assert.ok(
      stats.samples >= 1,
      `expected samples at the slip, got ${stats.samples}`,
    );
  });

  test("never learns from tier-3/4 weather (measured nowcast as forecast)", () => {
    // The live fallback tiers (3 = logbook hybrid, 4 = clear sky) cache the
    // latest-known *measured* wind as their "forecast" wind. Comparing
    // measured wind against itself yields ratio ≈ 1 by construction and
    // cements factor 1.0 ("WPF 100%") at anchorages visited without a real
    // forecast. The replay must refuse such hours; tier-1/2 and untagged
    // hours stay learnable.
    const historyData = {
      values: [
        { path: "navigation.state", method: "last" },
        { path: "navigation.speedThroughWater" },
        { path: "environment.wind.speedTrue" },
        { path: "navigation.position" },
      ],
      data: [],
    };
    for (const m of [0, 5, 10, 15, 20, 25]) {
      historyData.data.push([
        new Date(NOON + m * 60000).toISOString(),
        "anchored",
        0,
        4,
        [LON, LAT],
      ]);
    }

    const { WindProtectionStore } = require("../plugin/wind-protection.js");
    const nowcastWeather = makeWeather(NOON).map((p) => ({
      ...p,
      // Hybrid wind = the boat's own measured wind (~7.8 kn), not a forecast
      windSpeedKnots: 7.8,
      gustSpeedKnots: 7.8,
      tier: 3,
    }));
    const gated = new WindProtectionStore({ alpha: 0.5, maxPlaces: 10 });
    const stats = replayWindProtection({
      store: gated,
      config: { windProtection: { enabled: true, dwellMinutes: 15 } },
      historyData,
      weather: nowcastWeather,
      resolution: 300,
    });
    assert.strictEqual(
      stats.samples,
      0,
      "must not learn from self-referential nowcast wind",
    );
    assert.ok(
      stats.skippedNowcast >= 1,
      `expected nowcast skips, got ${stats.skippedNowcast}`,
    );
    assert.strictEqual(gated.sizeSpeed, 0);

    // Same hours tagged tier 1 (real forecast) do learn
    const realWeather = makeWeather(NOON).map((p) => ({ ...p, tier: 1 }));
    const learning = new WindProtectionStore({ alpha: 0.5, maxPlaces: 10 });
    const stats2 = replayWindProtection({
      store: learning,
      config: { windProtection: { enabled: true, dwellMinutes: 15 } },
      historyData,
      weather: realWeather,
      resolution: 300,
    });
    assert.ok(stats2.samples >= 1, "tier-1 hours stay learnable");
    assert.ok(learning.sizeSpeed >= 1);
  });
});

test.describe("populateFromHistory: wind protection", () => {
  test("seeds and persists the WPF store from history", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-wpf-"));
    const store = openStore(dataDir);
    try {
      const config = {
        battery: {
          socPath: "electrical.batteries.house.capacity.stateOfCharge",
        },
        solarArrays: [
          {
            id: "test-array",
            powerPath: "electrical.solar.test.power",
            capacityWp: 100,
          },
        ],
        mechanicalGenerators: [],
        windProtection: { enabled: true, dwellMinutes: 15 },
      };

      // History with wind columns + a :max gust column
      const historyData = {
        values: [
          { path: "electrical.solar.test.power" },
          { path: "electrical.batteries.house.capacity.stateOfCharge" },
          { path: "navigation.state", method: "last" },
          { path: "environment.wind.angleApparent" },
          { path: "navigation.speedThroughWater" },
          { path: "electrical.venus.dcPower" },
          { path: "electrical.venus.vebusDcPower" },
          { path: "environment.wind.speedTrue" },
          { path: "environment.wind.speedTrue", method: "max" },
          { path: "navigation.position" },
        ],
        data: [],
      };
      // columns: 0 ts, 1 solar, 2 soc, 3 nav, 4 awa, 5 stw, 6 dc, 7 ac, 8 windAvg, 9 windMax, 10 pos
      for (const m of [0, 5, 10, 15, 20, 25]) {
        historyData.data.push([
          new Date(NOON + m * 60000).toISOString(),
          50, // solar
          0.5, // soc
          "anchored",
          null,
          0,
          60,
          0,
          4, // wind avg m/s
          6, // wind max m/s
          [LON, LAT],
        ]);
      }

      const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes("/history/values")) {
          return { ok: true, json: async () => historyData };
        }
        if (u.includes("/history/paths")) {
          return { ok: true, json: async () => [] };
        }
        if (u.includes("archive-api")) {
          return {
            ok: true,
            json: async () => ({
              hourly: {
                time: ["2026-08-20T22:00"],
                shortwave_radiation: [800],
                cloud_cover: [null],
                wind_speed_10m: [27.782], // ~15 kn
                wind_gusts_10m: [37], // ~19.98 kn
                wind_direction_10m: [90],
              },
            }),
          };
        }
        throw new Error(`unexpected url ${u}`);
      };

      const result = await populateFromHistory({
        config,
        baseUrl: "http://localhost:3000",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
        latitude: LAT,
        longitude: LON,
        dataDir,
        store,
        resolution: 300,
        fetchImpl,
      });

      assert.ok(result.windProtection, "populate should report WPF stats");
      assert.ok(result.windProtection.samples >= 1);
      assert.ok(result.windProtection.places >= 1);

      // Persisted to disk
      const wpfFile = path.join(dataDir, "wind-protection.json");
      const persisted = JSON.parse(await fs.readFile(wpfFile, "utf8"));
      assert.ok(
        Object.keys(persisted.speedFactors || {}).length > 0,
        "speed factors persisted",
      );
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("omits windProtection when disabled in config", async () => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "bf-wpf-off-"));
    const store = openStore(dataDir);
    try {
      const config = {
        battery: {
          socPath: "electrical.batteries.house.capacity.stateOfCharge",
        },
        solarArrays: [
          {
            id: "test-array",
            powerPath: "electrical.solar.test.power",
            capacityWp: 100,
          },
        ],
        mechanicalGenerators: [],
        windProtection: { enabled: false },
      };
      const historyData = makeHistoryData();
      for (let m = 0; m < 30; m += 5) {
        pushTick(historyData, m, { solar: 50, soc: 0.5, navState: "anchored" });
      }
      const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes("/history/values")) {
          return { ok: true, json: async () => historyData };
        }
        if (u.includes("/history/paths")) {
          return { ok: true, json: async () => [] };
        }
        if (u.includes("archive-api")) {
          return {
            ok: true,
            json: async () => ({
              hourly: {
                time: ["2026-08-20T22:00"],
                shortwave_radiation: [800],
                cloud_cover: [null],
                wind_speed_10m: [27.782],
                wind_gusts_10m: [37],
                wind_direction_10m: [90],
              },
            }),
          };
        }
        throw new Error(`unexpected url ${u}`);
      };
      const result = await populateFromHistory({
        config,
        baseUrl: "http://localhost:3000",
        from: new Date(NOON - 3600000),
        to: new Date(NOON + 3600000),
        latitude: LAT,
        longitude: LON,
        dataDir,
        store,
        resolution: 300,
        fetchImpl,
      });
      assert.strictEqual(result.windProtection, null);
    } finally {
      store.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

test("fetchHistoricalWeatherTrack is cache-first: cached days make zero requests", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "backfill-cache-"));
  try {
    const bucket = { latitude: 60.17, longitude: 21.39 };
    // Pre-seed the cache for one day.
    await writeWeatherCache(
      dataDir,
      "2026-08-20",
      bucket,
      [
        {
          time: new Date("2026-08-20T12:00:00Z"),
          ghi: 800,
          cloudCover: 0,
          windSpeedKnots: 5,
          gustSpeedKnots: 8,
          windDirectionDeg: 90,
          tier: 1,
        },
      ],
      1,
    );
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(String(url));
      return { ok: true, json: async () => ({ hourly: { time: [] } }) };
    };
    const out = await fetchHistoricalWeatherTrack({
      dailyPositions: [
        { date: "2026-08-20", latitude: 60.174, longitude: 21.386 },
        { date: "2026-08-21", latitude: 60.174, longitude: 21.386 },
      ],
      fetchImpl,
      dataDir,
    });
    // The cached day produced no network call; only the uncached day did.
    assert.strictEqual(urls.length, 1);
    assert.match(urls[0], /2026-08-21/);
    // The cached day's hour is returned alongside the fetched day's.
    assert.ok(out.some((p) => p.time.getUTCHours() === 12));
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("fetchHistoricalWeatherTrack surfaces cached days in knots with their tier", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "backfill-cache-"));
  try {
    // Seed the cache in its m/s canonical shape (what readWeatherCache
    // returns). The track's shape is knots — cached days must be converted
    // so replay/sample consumers see the same fields as freshly fetched
    // days, with `tier` preserved so the WPF replay can gate on it.
    await writeWeatherCache(
      dataDir,
      "2026-08-20",
      { latitude: 60.17, longitude: 21.39 },
      [
        {
          time: new Date("2026-08-20T12:00:00Z"),
          ghi: 800,
          cloudCover: 0,
          windSpeedMs: 10,
          gustSpeedMs: 15,
          windDirectionDeg: 90,
          tier: 3,
        },
      ],
    );
    const out = await fetchHistoricalWeatherTrack({
      dailyPositions: [
        { date: "2026-08-20", latitude: 60.174, longitude: 21.386 },
      ],
      fetchImpl: async () => {
        throw new Error("network must not be touched");
      },
      dataDir,
    });
    assert.strictEqual(out.length, 1);
    // 10 m/s ≈ 19.44 kn, 15 m/s ≈ 29.16 kn
    assert.ok(Math.abs(out[0].windSpeedKnots - 10 * 1.94384) < 1e-9);
    assert.ok(Math.abs(out[0].gustSpeedKnots - 15 * 1.94384) < 1e-9);
    assert.strictEqual(out[0].tier, 3);
    // interpolateWeather exposes the tier for consumer-side gating
    const wx = interpolateWeather(out, new Date("2026-08-20T12:00:00Z"));
    assert.strictEqual(wx.tier, 3);
    assert.ok(Math.abs(wx.windSpeedKnots - 10 * 1.94384) < 1e-9);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("fetchHistoricalWeatherTrack re-fetches a windless tier-1 cached day (old writer lost the wind)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "backfill-cache-"));
  try {
    // Days written by the wind-dropping bug: real-forecast tier but every
    // hour null-wind. Cache-first would keep them forever, permanently
    // blocking the archive wind for those days — treat as a miss.
    await writeWeatherCache(
      dataDir,
      "2026-08-20",
      { latitude: 60.17, longitude: 21.39 },
      [
        {
          time: new Date("2026-08-20T12:00:00Z"),
          ghi: 800,
          cloudCover: 0,
          windSpeedMs: null,
          gustSpeedMs: null,
          windDirectionDeg: null,
          tier: 1,
        },
      ],
    );
    const urls = [];
    const out = await fetchHistoricalWeatherTrack({
      dailyPositions: [
        { date: "2026-08-20", latitude: 60.174, longitude: 21.386 },
      ],
      fetchImpl: async (url) => {
        urls.push(String(url));
        return {
          ok: true,
          json: async () => ({
            hourly: {
              time: ["2026-08-20T12:00"],
              shortwave_radiation: [800],
              cloud_cover: [0],
              wind_speed_10m: [10],
              wind_gusts_10m: [15],
              wind_direction_10m: [90],
            },
          }),
        };
      },
      dataDir,
    });
    assert.strictEqual(
      urls.length,
      1,
      "windless tier-1 day must be re-fetched",
    );
    assert.ok(out.some((p) => p.windSpeedKnots != null));
    // And the re-fetch repairs the cache (now with wind)
    const repaired = await readWeatherCache(dataDir, "2026-08-20", {
      latitude: 60.17,
      longitude: 21.39,
    });
    assert.ok(repaired?.some((p) => p.windSpeedMs != null));
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("fetchHistoricalWeatherTrack keeps a windless tier-4 cached day cached (legitimately windless)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "backfill-cache-"));
  try {
    // Clear-sky writes carry no wind by design; they are not corruption
    // and must not trigger a network re-fetch.
    await writeWeatherCache(
      dataDir,
      "2026-08-20",
      { latitude: 60.17, longitude: 21.39 },
      [
        {
          time: new Date("2026-08-20T12:00:00Z"),
          ghi: 800,
          cloudCover: 0,
          windSpeedMs: null,
          gustSpeedMs: null,
          windDirectionDeg: null,
          tier: 4,
        },
      ],
    );
    let calls = 0;
    const out = await fetchHistoricalWeatherTrack({
      dailyPositions: [
        { date: "2026-08-20", latitude: 60.174, longitude: 21.386 },
      ],
      fetchImpl: async () => {
        calls++;
        return { ok: true, json: async () => ({ hourly: { time: [] } }) };
      },
      dataDir,
    });
    assert.strictEqual(calls, 0, "windless tier-4 day stays cached");
    assert.ok(out.some((p) => p.ghi === 800));
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("fetchHistoricalWeatherTrack with allowNetwork:false is cache-only (zero requests)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "backfill-cache-"));
  try {
    // Pre-seed one cached day so cache-only still serves what it has
    await writeWeatherCache(
      dataDir,
      "2026-08-20",
      { latitude: 60.17, longitude: 21.39 },
      [
        {
          time: new Date("2026-08-20T12:00:00Z"),
          ghi: 800,
          cloudCover: 0,
          windSpeedKnots: 5,
          gustSpeedKnots: 8,
          windDirectionDeg: 90,
          tier: 1,
        },
      ],
      1,
    );
    const urls = [];
    const fetchImpl = async (url) => {
      urls.push(String(url));
      return { ok: true, json: async () => ({ hourly: { time: [] } }) };
    };
    const started = Date.now();
    const out = await fetchHistoricalWeatherTrack({
      dailyPositions: [
        { date: "2026-08-20", latitude: 60.174, longitude: 21.386 },
        { date: "2026-08-21", latitude: 60.174, longitude: 21.386 },
      ],
      fetchImpl,
      dataDir,
      allowNetwork: false,
    });
    // Cached day served, uncached day skipped: no fetch, no backoff sleeps
    assert.strictEqual(urls.length, 0);
    assert.strictEqual(out.length, 1);
    assert.ok(Date.now() - started < 1000, "cache-only must not back off");
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("fetchHistoricalWeather aborts a stalled request via the per-attempt timeout", async () => {
  let abortedAt = null;
  let abortObserved;
  const observed = new Promise((resolve) => {
    abortObserved = resolve;
  });
  // Behaves like real fetch: hangs until the request's abort signal fires
  const fetchImpl = (_url, opts) => {
    assert.ok(opts?.signal, "expected an AbortSignal on the request");
    return new Promise((_resolve, reject) => {
      opts.signal.addEventListener("abort", () => {
        abortedAt = Date.now();
        abortObserved();
        reject(new Error("This operation was aborted"));
      });
    });
  };
  const started = Date.now();
  // AbortSignal.timeout()'s timer does not keep the event loop alive on
  // every Node version (Node 22 CI runners hit this deterministically).
  // This test's only wake-up source is the abort signal, so without
  // another pending handle the event loop drains first and the runner
  // cancels the test with "Promise resolution is still pending but the
  // event loop has already resolved". Hold a ref'd timer open until the
  // abort is observed; if it ever fires, the assertion below fails with
  // a clear message instead of hanging on the runner's cancel.
  const keepAlive = setTimeout(() => {
    abortedAt = Date.now();
    abortObserved();
  }, 5000);
  try {
    // Don't await the full call: the retry chain backs off for ~30s; what
    // matters here is that the stalled attempt itself is aborted at the
    // timeout instead of hanging on the transport's own minutes-long one
    const pending = fetchHistoricalWeather({
      latitude: 60.17,
      longitude: 21.39,
      from: new Date("2026-08-20T00:00:00Z"),
      to: new Date("2026-08-20T23:59:59Z"),
      fetchImpl,
      timeoutMs: 50,
    });
    pending.catch(() => {});
    await observed;
    assert.ok(
      abortedAt - started < 5000,
      `abort fired after ${abortedAt - started}ms, expected ~50ms`,
    );
  } finally {
    clearTimeout(keepAlive);
  }
});

test("fetchHistoricalWeatherTrack persists-as-you-go (resumable after rate-limit)", async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "backfill-cache-"));
  try {
    let calls = 0;
    const fetchImpl = async (url) => {
      calls++;
      // First day succeeds, second day rate-limits past retries.
      if (calls === 1) {
        return {
          ok: true,
          json: async () => ({
            hourly: {
              time: ["2026-08-20T12:00"],
              shortwave_radiation: [800],
              cloud_cover: [0],
              wind_speed_10m: [10],
              wind_gusts_10m: [15],
              wind_direction_10m: [90],
            },
          }),
        };
      }
      return { ok: false, status: 429, headers: new Map() };
    };
    // Small backoff so the test stays fast.
    const out = await fetchHistoricalWeatherTrack({
      dailyPositions: [
        { date: "2026-08-20", latitude: 60.174, longitude: 21.386 },
        { date: "2026-08-21", latitude: 60.174, longitude: 21.386 },
      ],
      fetchImpl,
      dataDir,
      app: { debug: () => {} },
    });
    // First day's hour is present; second day failed but didn't abort.
    assert.ok(out.some((p) => p.time.getUTCHours() === 12));
    // The successful day was persisted, so a re-run with no network still
    // returns it.
    const cached = await readWeatherCache(dataDir, "2026-08-20", {
      latitude: 60.17,
      longitude: 21.39,
    });
    assert.ok(cached && cached.length > 0);
    assert.strictEqual(cached[0].tier, 1);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("fetchHistoricalWeatherTrack without dataDir is pure fetch (no cache)", async () => {
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    return {
      ok: true,
      json: async () => ({
        hourly: {
          time: ["2026-08-20T12:00"],
          shortwave_radiation: [800],
          cloud_cover: [0],
          wind_speed_10m: [10],
          wind_gusts_10m: [15],
          wind_direction_10m: [90],
        },
      }),
    };
  };
  const out = await fetchHistoricalWeatherTrack({
    dailyPositions: [
      { date: "2026-08-20", latitude: 60.174, longitude: 21.386 },
    ],
    fetchImpl,
  });
  assert.strictEqual(calls, 1);
  assert.strictEqual(out.length, 1);
});
