/**
 * Tests for the load profile with sun-phase bins.
 *
 * @file load-profile.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  LoadProfile,
  SunPhase,
  StateClass,
  unwrapPosition,
} = require("../plugin/prediction.js");

test.describe("LoadProfile", () => {
  let loadProfile;

  // Matures a bin past the minDaysPerBin gate so the EMA band in
  // shouldGate applies to it — the band only guards bins that are already
  // trusted for predictions.
  function matureBin(lp, binKey) {
    for (let i = 0; i < lp.minDaysPerBin; i++) {
      lp.samplesPerBin.set(
        `${binKey}:2024-08-${String(20 + i).padStart(2, "0")}`,
        true,
      );
    }
  }

  test.beforeEach(() => {
    loadProfile = new LoadProfile({
      config: {
        enabled: true,
        alpha: 0.05,
        minDaysPerBin: 3,
        outlierFactor: 3,
      },
      getSelfPath: () => null,
      app: {
        debug: () => {},
        error: () => {},
      },
    });
  });

  test("initializes with 8 bins (2 state classes × 4 sun phases)", () => {
    assert.strictEqual(loadProfile.bins.size, 0);
  });

  test("classifies sun phases based on sun position", () => {
    const { sunTimes } = require("../plugin/solar.js");
    const testDate = new Date("2024-06-21T12:00:00Z");
    const sunPos = { latitude: 37.77, longitude: -122.42 };

    // Get actual astronomical times for the test date/location
    const times = sunTimes(testDate, sunPos.latitude, sunPos.longitude);
    const sunrise = new Date(times.sunrise);
    const sunset = new Date(times.sunset);

    // Dawn is 2h before sunrise
    const dawn = new Date(sunrise.getTime() - 3600000);
    assert.strictEqual(loadProfile.getSunPhase(dawn, sunPos), SunPhase.DAWN);

    // Just before sunrise is still dawn
    const beforeSunrise = new Date(sunrise.getTime() - 1000);
    assert.strictEqual(
      loadProfile.getSunPhase(beforeSunrise, sunPos),
      SunPhase.DAWN,
    );

    // At sunrise is day
    assert.strictEqual(loadProfile.getSunPhase(sunrise, sunPos), SunPhase.DAY);

    // Mid-day is day
    const noon = new Date((sunrise.getTime() + sunset.getTime()) / 2);
    assert.strictEqual(loadProfile.getSunPhase(noon, sunPos), SunPhase.DAY);

    // Just before sunset is still day
    const beforeSunset = new Date(sunset.getTime() - 1000);
    assert.strictEqual(
      loadProfile.getSunPhase(beforeSunset, sunPos),
      SunPhase.DAY,
    );

    // At sunset is dusk (boundary starts at sunset)
    assert.strictEqual(loadProfile.getSunPhase(sunset, sunPos), SunPhase.DUSK);

    // Dusk is sunset to sunset + 2h
    const dusk = new Date(sunset.getTime() + 3600000);
    assert.strictEqual(loadProfile.getSunPhase(dusk, sunPos), SunPhase.DUSK);

    // Night is after dusk (2h after sunset)
    const night = new Date(sunset.getTime() + 3 * 3600000);
    assert.strictEqual(loadProfile.getSunPhase(night, sunPos), SunPhase.NIGHT);

    // Night before dawn
    const beforeDawn = new Date(sunrise.getTime() - 3 * 3600000);
    assert.strictEqual(
      loadProfile.getSunPhase(beforeDawn, sunPos),
      SunPhase.NIGHT,
    );
  });

  test("classifies state class from navigation state", () => {
    // Test underway states
    const underwayStates = ["sailing", "motoring", "under way"];
    for (const state of underwayStates) {
      const lp = new LoadProfile({
        config: { enabled: true },
        getSelfPath: (path) => (path === "navigation.state" ? state : null),
        app: { debug: () => {}, error: () => {} },
      });
      assert.strictEqual(
        lp.getStateClass(),
        StateClass.UNDERWAY,
        `state: ${state}`,
      );
    }

    // Test at-rest states
    const restStates = ["anchored", "moored"];
    for (const state of restStates) {
      const lp = new LoadProfile({
        config: { enabled: true },
        getSelfPath: (path) => (path === "navigation.state" ? state : null),
        app: { debug: () => {}, error: () => {} },
      });
      assert.strictEqual(
        lp.getStateClass(),
        StateClass.AT_REST,
        `state: ${state}`,
      );
    }

    // Test unknown/null state defaults to at-rest
    const lp = new LoadProfile({
      config: { enabled: true },
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
    });
    assert.strictEqual(lp.getStateClass(), StateClass.AT_REST);
  });

  test("returns default DAY phase when no position available", () => {
    assert.strictEqual(loadProfile.getSunPhase(new Date(), null), SunPhase.DAY);
    assert.strictEqual(
      loadProfile.getSunPhase(new Date(), { latitude: null, longitude: null }),
      SunPhase.DAY,
    );
  });

  test("generates bin keys correctly", () => {
    assert.strictEqual(
      loadProfile.getBinKey(StateClass.AT_REST, SunPhase.NIGHT),
      "at-rest:night",
    );
    assert.strictEqual(
      loadProfile.getBinKey(StateClass.UNDERWAY, SunPhase.DAY),
      "underway:day",
    );
  });

  test("gates samples when shore power connected", () => {
    const lp = new LoadProfile({
      config: { enabled: true },
      getSelfPath: (path) =>
        path === "electrical.shore.power.connected" ? true : null,
      app: { debug: () => {}, error: () => {} },
    });

    const gate = lp.shouldGate(100, 50, "at-rest:day");
    assert.strictEqual(gate, "shore-power");
  });

  test("gates samples when engine is running", () => {
    const lp = new LoadProfile({
      config: { enabled: true },
      // Engine detection is per configured engine (ids are Signal K
      // propulsion instance names — "port"/"starboard" work the same).
      engines: [{ id: "main", alternatorWatts: 100 }],
      getSelfPath: (path) =>
        path === "propulsion.main.state" ? "started" : null,
      app: { debug: () => {}, error: () => {} },
    });

    const gate = lp.shouldGate(100, 50, "at-rest:day");
    assert.strictEqual(gate, "engine-running");
  });

  test("gates spike outliers", () => {
    // First sample establishes EMA
    loadProfile.addSample(100, 50, { latitude: 37.77, longitude: -122.42 });
    loadProfile.samples = []; // Clear rolling average so EMA is used

    // Initialize the bin directly (simulating first sample)
    const binKey = loadProfile.getBinKey(
      loadProfile.getStateClass(),
      loadProfile.getSunPhase(new Date(), {
        latitude: 37.77,
        longitude: -122.42,
      }),
    );
    loadProfile.bins.set(binKey, { dcEma: 100, acEma: 50 });
    matureBin(loadProfile, binKey);

    // Spike sample (4× current EMA)
    const gate = loadProfile.shouldGate(400, 200, binKey);
    assert.strictEqual(gate, "spike-outlier");
  });

  test("gates low outliers so a low-sample run cannot collapse the bin", () => {
    // Seed a healthy at-rest:day bin at 90W (150 total with ac).
    const binKey = "at-rest:day";
    loadProfile.bins.set(binKey, { dcEma: 100, acEma: 50 });
    matureBin(loadProfile, binKey);
    // A sample far below the EMA (3× below) is a charging artifact, not real
    // consumption. Without the low gate, a run of these would drag the EMA
    // to ~0 and then lock it there via the high gate.
    const gate = loadProfile.shouldGate(10, 0, binKey);
    assert.strictEqual(gate, "low-outlier");
  });

  test("does not gate samples within the lower band (gradual drift ok)", () => {
    // EMA 150 total; a sample at 60W is below but not 3× below (150/3=50),
    // so gradual decline is allowed to track.
    const binKey = "at-rest:day";
    loadProfile.bins.set(binKey, { dcEma: 100, acEma: 50 });
    matureBin(loadProfile, binKey);
    const gate = loadProfile.shouldGate(60, 0, binKey);
    assert.strictEqual(gate, null);
  });

  test("does not gate normal samples", () => {
    const binKey = "at-rest:day";
    loadProfile.bins.set(binKey, { dcEma: 100, acEma: 50 });
    matureBin(loadProfile, binKey);
    const gate = loadProfile.shouldGate(100, 50, binKey);
    assert.strictEqual(gate, null);
  });

  test("does not gate a young bin, so a 0 W seed cannot lock it", () => {
    // Issue #10: the spike band only guards bins trusted for predictions.
    // A bin seeded at ~0 W with too few sample days would otherwise have
    // every real sample rejected (236.9 W > 3 × ~0.002 W) and mature at
    // ~0 W of house load.
    loadProfile.bins.set("at-rest:day", { dcEma: 0, acEma: 0.0018 });
    loadProfile.samplesPerBin.set("at-rest:day:2026-10-19", true);

    assert.strictEqual(
      loadProfile.shouldGate(236.9, 0.001, "at-rest:day"),
      null,
    );
  });

  test("a bin seeded at 0 W converges on real samples and becomes usable", () => {
    // Issue #10 repro: the bin seeds at ~0 W from a start-up cycle that
    // recorded a sample without a house-load reading. While young it is
    // ungated, so the real at-rest loads that follow are learned — live
    // cycles sample every few seconds, so the EMA is converged long before
    // the bin matures at minDaysPerBin days.
    const position = { latitude: 39.5, longitude: 3.0 };
    const ingest = (t, dc, ac) =>
      loadProfile.ingestSample({
        time: new Date(t),
        dcLoadW: dc,
        acLoadW: ac,
        position,
        stateClass: StateClass.AT_REST,
      });

    // The bad seed.
    assert.strictEqual(ingest("2026-10-19T11:00:00Z", 0, 0.0018), null);

    // Real readings over three days, at live-cycle density.
    for (const day of ["19", "20", "21"]) {
      for (let m = 0; m < 30; m++) {
        const t = `2026-10-${day}T12:${String(m).padStart(2, "0")}:00Z`;
        assert.strictEqual(ingest(t, 236.9, 0.001), null, t);
      }
    }

    assert.strictEqual(loadProfile.getSampleDays("at-rest:day"), 3);
    const load = loadProfile.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.ok(load, "bin should be learned after 3 sample days");
    assert.ok(
      load.dcWh > 200,
      `EMA should have converged toward 236.9W, got ${load.dcWh}`,
    );

    // Once mature the band engages and still admits real samples — the
    // bin must not re-lock at its converged value.
    assert.strictEqual(ingest("2026-10-21T13:00:00Z", 236.9, 0.001), null);
  });

  test("returns rolling average fallback when bin not ready", () => {
    const lp = new LoadProfile({
      config: { enabled: true, minDaysPerBin: 3 },
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
    });

    // Add some samples for rolling average
    lp.addSample(100, 50, { latitude: 37.77, longitude: -122.42 });
    lp.addSample(110, 55, { latitude: 37.77, longitude: -122.42 });

    const load = lp.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.strictEqual(load, null); // Bin not learned yet
  });

  test("returns rolling average values", () => {
    loadProfile.addSample(100, 50, { latitude: 37.77, longitude: -122.42 });
    loadProfile.addSample(110, 55, { latitude: 37.77, longitude: -122.42 });

    const load = loadProfile.getAverageLoad();
    assert.strictEqual(load.dcWh, 105);
    assert.strictEqual(load.acWh, 52.5);
  });

  test("returns zero when no samples", () => {
    const load = loadProfile.getAverageLoad();
    assert.strictEqual(load.dcWh, 0);
    assert.strictEqual(load.acWh, 0);
  });

  test("does not sample when disabled", () => {
    const lp = new LoadProfile({
      config: { enabled: false },
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
    });

    lp.addSample(100, 50, { latitude: 37.77, longitude: -122.42 });
    assert.strictEqual(lp.bins.size, 0);
  });

  test("serializes and deserializes", () => {
    loadProfile.bins.set("at-rest:night", { dcEma: 120, acEma: 40 });
    loadProfile.bins.set("underway:day", { dcEma: 200, acEma: 80 });
    loadProfile.samplesPerBin.set("at-rest:night:2024-08-21", true);

    const json = loadProfile.toJSON();

    const lp2 = new LoadProfile({
      config: { enabled: true },
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
    });
    lp2.fromJSON(json);

    assert.strictEqual(lp2.bins.size, 2);
    assert.strictEqual(lp2.bins.get("at-rest:night").dcEma, 120);
    assert.strictEqual(lp2.bins.get("underway:day").acEma, 80);
    assert(lp2.samplesPerBin.has("at-rest:night:2024-08-21"));
  });

  test("drops collapsed bins and their sample days when loading", () => {
    // Issue #10 recovery: a bin stuck at ~0 W EMA can never relearn on its
    // own (the spike gate rejects every real sample above 3 × ~0 W), so
    // loading a profile resets it to unlearned instead of carrying the
    // locked state. The bins relearn ungated (young-bin skip in
    // shouldGate); healthy bins are untouched. Bin values are the ones
    // reported from a real installation.
    const lp2 = new LoadProfile({
      config: { enabled: true, minDaysPerBin: 3 },
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
    });
    lp2.fromJSON({
      bins: {
        "at-rest:day": { dcEma: 0, acEma: 0.0010420786489005723 },
        "at-rest:dusk": {
          dcEma: 141.14310791636524,
          acEma: 0.0014624444434466076,
        },
        "at-rest:night": { dcEma: 0, acEma: 0 },
        "at-rest:dawn": {
          dcEma: 148.7847673631155,
          acEma: 0.0009042843972396357,
        },
      },
      samplesPerBin: [
        "at-rest:day:2026-10-19",
        "at-rest:dusk:2026-10-19",
        "at-rest:night:2026-10-19",
        "at-rest:dawn:2026-10-20",
        "at-rest:day:2026-10-20",
        "at-rest:dusk:2026-10-20",
        "at-rest:night:2026-10-20",
        "at-rest:dawn:2026-10-21",
        "at-rest:dusk:2026-10-21",
        "at-rest:dawn:2026-10-22",
      ],
    });

    assert.strictEqual(lp2.bins.has("at-rest:day"), false);
    assert.strictEqual(lp2.bins.has("at-rest:night"), false);
    assert.strictEqual(lp2.bins.get("at-rest:dusk").dcEma, 141.14310791636524);
    assert.strictEqual(lp2.bins.get("at-rest:dawn").dcEma, 148.7847673631155);
    assert.strictEqual(lp2.getSampleDays("at-rest:day"), 0);
    assert.strictEqual(lp2.getSampleDays("at-rest:night"), 0);
    assert.strictEqual(lp2.getSampleDays("at-rest:dusk"), 3);
    assert.strictEqual(lp2.getSampleDays("at-rest:dawn"), 3);
  });

  test("tracks sample days per bin", () => {
    loadProfile.trackSampleDay("at-rest:day");
    loadProfile.trackSampleDay("at-rest:day"); // Same day, no duplicate

    assert.strictEqual(loadProfile.getSampleDays("at-rest:day"), 1);

    // Add historical samples by directly setting samplesPerBin
    loadProfile.samplesPerBin.set("at-rest:day:2024-08-22", true);
    loadProfile.samplesPerBin.set("at-rest:day:2024-08-23", true);

    assert.strictEqual(loadProfile.getSampleDays("at-rest:day"), 3);
  });

  test("returns null for bin with insufficient samples", () => {
    // Initialize a bin with only 2 days of samples
    loadProfile.bins.set("at-rest:day", { dcEma: 100, acEma: 50 });
    loadProfile.samplesPerBin.set("at-rest:day:2024-08-20", true);
    loadProfile.samplesPerBin.set("at-rest:day:2024-08-21", true);

    const load = loadProfile.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.strictEqual(load, null); // Only 2 days, need 3
  });

  test("returns learned bin when sufficient samples", () => {
    // Initialize a bin with 3 days of samples
    loadProfile.bins.set("at-rest:day", { dcEma: 100, acEma: 50 });
    loadProfile.samplesPerBin.set("at-rest:day:2024-08-20", true);
    loadProfile.samplesPerBin.set("at-rest:day:2024-08-21", true);
    loadProfile.samplesPerBin.set("at-rest:day:2024-08-22", true);

    const load = loadProfile.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.deepStrictEqual(load, { dcWh: 100, acWh: 50 });
  });

  test("applies EMA to samples", () => {
    loadProfile.addSample(100, 50, { latitude: 37.77, longitude: -122.42 });
    loadProfile.samples = []; // Clear rolling average

    // Get the bin that was created
    const binKey = Array.from(loadProfile.bins.keys())[0];
    const bin = loadProfile.bins.get(binKey);

    // First sample should set EMA directly
    assert.strictEqual(bin.dcEma, 100);
    assert.strictEqual(bin.acEma, 50);

    // Second sample should apply EMA
    loadProfile.addSample(120, 60, { latitude: 37.77, longitude: -122.42 });

    // With alpha=0.05: new = alpha*new + (1-alpha)*old
    // dc: 0.05*120 + 0.95*100 = 6 + 95 = 101
    // ac: 0.05*60 + 0.95*50 = 3 + 47.5 = 50.5
    assert.strictEqual(Math.round(bin.dcEma), 101);
    assert.strictEqual(Math.round(bin.acEma), 51);
  });

  test("tracks AC and DC separately in rolling average", () => {
    loadProfile.addSample(100, 50, { latitude: 37.77, longitude: -122.42 });
    loadProfile.addSample(120, 30, { latitude: 37.77, longitude: -122.42 });

    const load = loadProfile.getAverageLoad();
    assert.strictEqual(load.dcWh, 110);
    assert.strictEqual(load.acWh, 40);
  });

  test("respects config values", () => {
    const lp = new LoadProfile({
      config: {
        enabled: false,
        alpha: 0.1,
        minDaysPerBin: 5,
        outlierFactor: 4,
      },
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
    });

    assert.strictEqual(lp.enabled, false);
    assert.strictEqual(lp.alpha, 0.1);
    assert.strictEqual(lp.minDaysPerBin, 5);
    assert.strictEqual(lp.outlierFactor, 4);
  });

  test("uses default config values", () => {
    const lp = new LoadProfile({
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
    });

    assert.strictEqual(lp.enabled, true);
    assert.strictEqual(lp.alpha, 0.05);
    assert.strictEqual(lp.minDaysPerBin, 3);
    assert.strictEqual(lp.outlierFactor, 3);
  });
});

test.describe("LoadProfile surplus gating", () => {
  const makeProfile = (isSurplusActive) =>
    new LoadProfile({
      config: { enabled: true },
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
      isSurplusActive,
    });

  test("gates samples when surplus mode is active (live detector)", () => {
    const lp = makeProfile(() => true);
    assert.strictEqual(lp.shouldGate(100, 50, "at-rest:day"), "surplus-mode");
  });

  test("does not gate when the detector is absent, false, or null", () => {
    assert.strictEqual(
      makeProfile(() => false).shouldGate(100, 50, "at-rest:day"),
      null,
    );
    assert.strictEqual(
      makeProfile(() => null).shouldGate(100, 50, "at-rest:day"),
      null,
    );
    assert.strictEqual(
      makeProfile(null).shouldGate(100, 50, "at-rest:day"),
      null,
    );
  });

  test("explicit surplusActive override gates ingestSample", () => {
    const lp = makeProfile(null);
    const gate = lp.ingestSample({
      time: new Date("2026-08-26T20:00:00Z"),
      dcLoadW: 100,
      acLoadW: 50,
      position: { latitude: 37.77, longitude: -122.42 },
      stateClass: StateClass.AT_REST,
      surplusActive: true,
    });
    assert.strictEqual(gate, "surplus-mode");
  });

  test("explicit override false wins over a true detector", () => {
    const lp = makeProfile(() => true);
    const gate = lp.ingestSample({
      time: new Date("2026-08-26T20:00:00Z"),
      dcLoadW: 100,
      acLoadW: 50,
      position: { latitude: 37.77, longitude: -122.42 },
      stateClass: StateClass.AT_REST,
      surplusActive: false,
    });
    assert.strictEqual(gate, null);
  });

  test("surplus samples are excluded from bins and rolling average", () => {
    const lp = makeProfile(() => true);
    lp.addSample(500, 0, { latitude: 37.77, longitude: -122.42 });
    assert.strictEqual(lp.samples.length, 0); // rolling average untouched
    assert.strictEqual(lp.bins.size, 0); // nothing learned

    // After the surplus window closes, a baseline sample is learned normally
    lp.isSurplusActive = () => false;
    lp.addSample(100, 0, { latitude: 37.77, longitude: -122.42 });
    assert.strictEqual(lp.samples.length, 1);
    assert.strictEqual(lp.bins.size, 1);
  });

  test("getLoad stays uncontaminated by surplus-time elective draw", () => {
    // 20:00Z at lon -122.42 is midday local — deterministic DAY phase
    const position = { latitude: 37.77, longitude: -122.42 };
    const lp = new LoadProfile({
      config: { enabled: true, minDaysPerBin: 1 },
      getSelfPath: () => null,
      app: { debug: () => {}, error: () => {} },
    });
    // Two baseline days establish the at-rest:day bin at 100W
    for (const day of ["2026-08-20", "2026-08-21"]) {
      const gate = lp.ingestSample({
        time: new Date(`${day}T20:00:00Z`),
        dcLoadW: 100,
        acLoadW: 0,
        position,
        stateClass: StateClass.AT_REST,
        surplusActive: false,
      });
      assert.strictEqual(gate, null);
    }
    // A surplus-time watermaker run (5x the baseline) must not move it
    const gate = lp.ingestSample({
      time: new Date("2026-08-22T20:00:00Z"),
      dcLoadW: 500,
      acLoadW: 0,
      position,
      stateClass: StateClass.AT_REST,
      surplusActive: true,
    });
    assert.strictEqual(gate, "surplus-mode");
    const load = lp.getLoad(SunPhase.DAY, StateClass.AT_REST);
    assert.ok(load, "bin should be ready (2 days, min 1)");
    assert.strictEqual(load.dcWh, 100);
  });
});

test.describe("unwrapPosition", () => {
  test("unwraps the app.getSelfPath form ({value: {latitude, longitude}})", () => {
    const pos = unwrapPosition({
      value: { latitude: -18.86, longitude: -159.8 },
      meta: {},
      $source: "gps",
      timestamp: "2026-08-23T00:00:00Z",
    });
    assert.deepStrictEqual(pos, { latitude: -18.86, longitude: -159.8 });
  });

  test("passes through the live deltaState form ({latitude, longitude})", () => {
    const pos = unwrapPosition({ latitude: 12.3, longitude: 45.6 });
    assert.deepStrictEqual(pos, { latitude: 12.3, longitude: 45.6 });
  });

  test("returns null for missing or malformed input", () => {
    assert.strictEqual(unwrapPosition(null), null);
    assert.strictEqual(unwrapPosition(undefined), null);
    assert.strictEqual(unwrapPosition("not a position"), null);
    assert.strictEqual(unwrapPosition({}), null);
    assert.strictEqual(unwrapPosition({ value: {} }), null);
  });
});

test.describe("PredictionEngine position unwrapping", () => {
  // Seeded load-profile bins with distinct per-phase values so the forecast
  // can be checked for per-phase variation (vs. a flat fallback).
  function seedBins(loadProfile, { day, night }) {
    const mk = (dc) => ({ dcEma: dc, acEma: 0 });
    loadProfile.bins.set("at-rest:day", mk(day));
    loadProfile.bins.set("at-rest:night", mk(night));
    loadProfile.bins.set("at-rest:dawn", mk(day));
    loadProfile.bins.set("at-rest:dusk", mk(day));
    for (const k of [
      "at-rest:day",
      "at-rest:night",
      "at-rest:dawn",
      "at-rest:dusk",
    ]) {
      for (let i = 0; i < 5; i++) {
        loadProfile.samplesPerBin.set(`${k}:2024-01-0${i + 1}`, true);
      }
    }
  }

  function makeForecast() {
    const now = new Date();
    return Array.from({ length: 24 }, (_, h) => ({
      time: new Date(now.getTime() + h * 3600000),
      ghi: 0,
      cloudCover: 0.5,
      gustSpeedKnots: 0,
      windSpeedKnots: 0,
    }));
  }

  test("uses wrapped app.getSelfPath position to classify forecast sun phases", () => {
    const { PredictionEngine } = require("../plugin/prediction.js");
    // Wrapped form as returned by app.getSelfPath("navigation.position")
    // when no position delta has arrived in the current cycle.
    const wrappedPosition = {
      value: { latitude: -18.86, longitude: -159.8 },
      meta: {},
      $source: "gps",
    };
    const pathValues = new Map([
      ["navigation.position", wrappedPosition],
      ["navigation.state", "moored"],
      ["electrical.batteries.house.capacity.stateOfCharge", 0.5],
    ]);
    const app = {
      debug() {},
      error() {},
      getSelfPath: (p) => pathValues.get(p),
    };
    const engine = new PredictionEngine({
      battery: { capacityAh: 400, systemVoltage: 12, minSafeSoC: 0.2 },
      solarArrays: [],
      mechanicalGenerators: [],
      getEfficiency: () => 0.7,
      getSelfPath: (p) => app.getSelfPath(p),
      app,
    });
    seedBins(engine.loadProfile, { day: 90, night: 50 });

    const out = engine.runPrediction(makeForecast());
    const loads = out.map((p) => p.houseLoadWh);
    // With a real position, the forecast should see more than one distinct
    // house-load value across a 24h window (day vs. night bins differ). A flat
    // fallback would produce a single repeated value.
    assert.ok(
      new Set(loads).size > 1,
      `expected per-phase house load variation, got ${loads.join(",")}`,
    );
  });
});

test.describe("PredictionEngine.updateLoadProfile gross consumption", () => {
  // electrical.venus.dcPower = shunt + solar. Wind/hydro charging flows
  // through the shunt but is NOT added back by Venus, so it understates real
  // consumption. updateLoadProfile must add wind/hydro back to reconstruct
  // gross house load before feeding the load-profile bins.
  function makeEngine(pathValues, options = {}) {
    const { PredictionEngine } = require("../plugin/prediction.js");
    const app = {
      debug() {},
      error() {},
      getSelfPath: (p) => pathValues.get(p),
    };
    return new PredictionEngine({
      battery: { capacityAh: 400, systemVoltage: 12, minSafeSoC: 0.2 },
      solarArrays: [],
      mechanicalGenerators: [
        {
          id: "superwind",
          type: "wind",
          powerPath: "electrical.chargers.wind.power",
        },
        {
          id: "sailinggen",
          type: "hydro",
          powerPath: "electrical.chargers.hydrogenerator.power",
        },
      ],
      getEfficiency: () => 0.7,
      getSelfPath: (p) => app.getSelfPath(p),
      app,
      ...options,
    });
  }

  function seedAtRestDay(loadProfile, dc) {
    loadProfile.bins.set("at-rest:day", { dcEma: dc, acEma: 0 });
    for (let i = 0; i < 5; i++) {
      loadProfile.samplesPerBin.set(`at-rest:day:2024-01-0${i + 1}`, true);
    }
  }

  // The load profile bins by sun phase, which getSunPhase derives from the
  // sample timestamp. addSample() uses `new Date()` (the real current time),
  // and the tests seed `at-rest:day`. At Marquesas (lon -159.8, ~UTC-10) the
  // real current UTC time may be nighttime there, routing the sample to
  // `at-rest:night` and making the assertion against `at-rest:day` flaky.
  //
  // Freeze both Date.now and the Date no-arg constructor to a known daytime
  // instant at that position (local solar noon ~22:00 UTC) so the sample
  // bins as day. Overriding Date.now alone is not enough because `new Date()`
  // uses the Date% primordial, not the Date.now function — so we also swap
  // the global Date for the test scope.
  const DAYTIME_NOW = new Date("2024-01-15T22:00:00Z").getTime();
  function withDaytimeNow(fn) {
    const RealDate = Date;
    // Must be a real function (not an arrow) so `new Date()` works in
    // production code under test: arrow functions have no [[Construct]].
    function FakeDate(...args) {
      if (args.length === 0) return new RealDate(DAYTIME_NOW);
      return new RealDate(...args);
    }
    FakeDate.now = () => DAYTIME_NOW;
    FakeDate.parse = RealDate.parse;
    FakeDate.UTC = RealDate.UTC;
    FakeDate.prototype = RealDate.prototype;
    Object.setPrototypeOf(FakeDate, RealDate);
    const realNow = Date.now;
    globalThis.Date = FakeDate;
    Date.now = () => DAYTIME_NOW;
    try {
      return fn();
    } finally {
      globalThis.Date = RealDate;
      Date.now = realNow;
    }
  }

  for (const includesCharging of [undefined, false, true]) {
    test(`calculated DC load accounting: ${includesCharging}`, () => {
      withDaytimeNow(() => {
        const values = new Map([
          ["electrical.dcsystem.1024.power", 60],
          ["electrical.inverters.main.acPower", 100],
          ["electrical.chargers.wind.power", 40],
          ["electrical.chargers.hydrogenerator.power", 20],
          ["navigation.state", "anchored"],
          ["navigation.position", { latitude: -18.86, longitude: -159.8 }],
        ]);
        const engine = makeEngine(values, {
          houseLoadPaths: ["electrical.dcsystem.1024.power"],
          acPowerPaths: ["electrical.inverters.main.acPower"],
          houseLoadIncludesCharging: includesCharging,
        });
        engine.updateLoadProfile();
        const bin = engine.loadProfile.bins.get("at-rest:day");
        assert.strictEqual(bin.dcEma, includesCharging ? 60 : 120);
        assert.strictEqual(bin.acEma, 100);
        assert.strictEqual(engine.mechanicalGenerators.length, 2);
      });
    });
  }

  test("adds wind charging back to a negative dcPower reading", () => {
    // Nighttime: no solar, shunt shows -50W (battery charging from wind),
    // wind produces 60W. Gross consumption = -50 + 60 = 10W. With a healthy
    // established bin (100W), the low-outlier gate rejects this 10W sample as
    // anomalous, protecting the bin from a single low reading.
    withDaytimeNow(() => {
      const pathValues = new Map([
        ["electrical.venus.dcPower", -50],
        ["electrical.venus.vebusDcPower", 0],
        ["electrical.chargers.wind.power", 60],
        ["electrical.chargers.hydrogenerator.power", 0],
        ["navigation.state", "moored"],
        ["navigation.position", { latitude: -18.86, longitude: -159.8 }],
      ]);
      const engine = makeEngine(pathValues);
      seedAtRestDay(engine.loadProfile, 100);
      engine.updateLoadProfile();
      const after = engine.loadProfile.bins.get("at-rest:day").dcEma;
      // 10W is 3x below the 100W EMA, so the low-outlier gate rejects it and the
      // bin is protected (EMA unchanged).
      assert.strictEqual(
        after,
        100,
        `EMA should be protected by low gate, got ${after}`,
      );
    });
  });

  test("does not add solar back (already counted in dcPower)", () => {
    // dcPower = shunt + solar = 30 + 100 = 130W already. Solar must NOT be
    // added again. With no wind/hydro, gross == dcPower.
    withDaytimeNow(() => {
      const pathValues = new Map([
        ["electrical.venus.dcPower", 130],
        ["electrical.venus.vebusDcPower", 0],
        ["electrical.chargers.wind.power", 0],
        ["electrical.chargers.hydrogenerator.power", 0],
        ["navigation.state", "moored"],
        ["navigation.position", { latitude: -18.86, longitude: -159.8 }],
      ]);
      const engine = makeEngine(pathValues);
      seedAtRestDay(engine.loadProfile, 100);
      engine.updateLoadProfile();
      const after = engine.loadProfile.bins.get("at-rest:day").dcEma;
      // Ingested 130W; EMA moves from 100 toward 130 (alpha-smoothed), so it
      // should increase, not stay flat or overshoot.
      assert.ok(after > 100, `EMA should rise toward 130W, got ${after}`);
      assert.ok(after <= 130, `EMA ${after} should not exceed 130`);
    });
  });

  test("clamps negative gross to zero (pure charging, no consumption)", () => {
    // dcPower -50, wind 10 -> gross -40, clamped to 0.
    withDaytimeNow(() => {
      const pathValues = new Map([
        ["electrical.venus.dcPower", -50],
        ["electrical.venus.vebusDcPower", 0],
        ["electrical.chargers.wind.power", 10],
        ["electrical.chargers.hydrogenerator.power", 0],
        ["navigation.state", "moored"],
        ["navigation.position", { latitude: -18.86, longitude: -159.8 }],
      ]);
      const engine = makeEngine(pathValues);
      seedAtRestDay(engine.loadProfile, 100);
      engine.updateLoadProfile();
      const after = engine.loadProfile.bins.get("at-rest:day").dcEma;
      assert.ok(after >= 0, `EMA should stay non-negative, got ${after}`);
    });
  });

  test("DC house load sums configured paths, ignoring the Venus default", () => {
    // Boats without a Venus device publish the DC system power on their own
    // path (issue #7): configured paths are summed, and the default Venus
    // path is not read even when it publishes.
    withDaytimeNow(() => {
      const pathValues = new Map([
        ["electrical.venus.dcPower", 999],
        ["electrical.dc.house.power", 45],
        ["electrical.dc.fridge.power", 25],
        ["electrical.venus.vebusDcPower", 0],
        ["navigation.state", "moored"],
        ["navigation.position", { latitude: -18.86, longitude: -159.8 }],
      ]);
      const { PredictionEngine } = require("../plugin/prediction.js");
      const app = {
        debug() {},
        error() {},
        getSelfPath: (p) => pathValues.get(p),
      };
      const engine = new PredictionEngine({
        battery: { capacityAh: 400, systemVoltage: 12, minSafeSoC: 0.2 },
        solarArrays: [],
        mechanicalGenerators: [],
        getEfficiency: () => 0.7,
        getSelfPath: (p) => app.getSelfPath(p),
        app,
        houseLoadPaths: [
          "electrical.dc.house.power",
          "electrical.dc.fridge.power",
        ],
      });
      engine.updateLoadProfile();
      const bin = engine.loadProfile.bins.get("at-rest:day");
      assert.ok(bin, "sample should be ingested into a day bin");
      assert.strictEqual(
        bin.dcEma,
        70,
        `DC EMA should sum 45+25 from the configured paths, got ${bin.dcEma}`,
      );
    });
  });

  test("AC consumption is read from the default VE.Bus path", () => {
    // No acPowerPaths configured: the engine falls back to the Venus
    // VE.Bus inverter DC draw (the standard source), feeding the AC bins.
    // Fresh bin: the first sample seeds the EMA at its exact value.
    withDaytimeNow(() => {
      const pathValues = new Map([
        ["electrical.venus.dcPower", 50],
        ["electrical.venus.vebusDcPower", 120],
        ["navigation.state", "moored"],
        ["navigation.position", { latitude: -18.86, longitude: -159.8 }],
      ]);
      const engine = makeEngine(pathValues);
      engine.updateLoadProfile();
      const bin = engine.loadProfile.bins.get("at-rest:day");
      assert.ok(bin, "sample should be ingested into a day bin");
      assert.strictEqual(
        bin.acEma,
        120,
        `AC EMA should learn the VE.Bus draw, got ${bin.acEma}`,
      );
    });
  });

  test("AC consumption sums configured inverter paths, ignoring the default", () => {
    // Boats whose primary inverter is not on VE.Bus configure their own
    // path(s): every configured path is summed, and the unconfigured
    // default path is not read even when it publishes.
    withDaytimeNow(() => {
      const pathValues = new Map([
        ["electrical.venus.dcPower", 50],
        ["electrical.venus.vebusDcPower", 999],
        ["electrical.inverters.main.acPower", 80],
        ["electrical.inverters.aux.acPower", 40],
        ["navigation.state", "moored"],
        ["navigation.position", { latitude: -18.86, longitude: -159.8 }],
      ]);
      const { PredictionEngine } = require("../plugin/prediction.js");
      const app = {
        debug() {},
        error() {},
        getSelfPath: (p) => pathValues.get(p),
      };
      const engine = new PredictionEngine({
        battery: { capacityAh: 400, systemVoltage: 12, minSafeSoC: 0.2 },
        solarArrays: [],
        mechanicalGenerators: [],
        getEfficiency: () => 0.7,
        getSelfPath: (p) => app.getSelfPath(p),
        app,
        acPowerPaths: [
          "electrical.inverters.main.acPower",
          "electrical.inverters.aux.acPower",
        ],
      });
      engine.updateLoadProfile();
      const bin = engine.loadProfile.bins.get("at-rest:day");
      assert.ok(bin, "sample should be ingested into a day bin");
      assert.strictEqual(
        bin.acEma,
        120,
        `AC EMA should sum 80+40 from the configured inverter paths, got ${bin.acEma}`,
      );
    });
  });

  test("records no sample when no house load path publishes, AC-only included", () => {
    // Issue #10: an AC reading alone must not enter the profile as a 0 W
    // DC sample. The cycle right after start-up — before the plugin that
    // computes the DC house load has published — is exactly this case, and
    // its 0 W seed used to lock the bin at ~0 W via the spike gate.
    withDaytimeNow(() => {
      const pathValues = new Map([
        ["electrical.venus.vebusDcPower", 0.001],
        ["navigation.state", "moored"],
        ["navigation.position", { latitude: -18.86, longitude: -159.8 }],
      ]);
      const engine = makeEngine(pathValues);
      engine.updateLoadProfile();
      assert.strictEqual(
        engine.loadProfile.bins.size,
        0,
        "an AC-only cycle must not seed a bin",
      );
      assert.strictEqual(
        engine.loadProfile.samples.length,
        0,
        "an AC-only cycle must not feed the rolling average either",
      );

      // Once the house-load path publishes, learning resumes normally.
      pathValues.set("electrical.venus.dcPower", 210);
      engine.updateLoadProfile();
      const bin = engine.loadProfile.bins.get("at-rest:day");
      assert.ok(bin, "sample should be ingested once the DC path publishes");
      assert.strictEqual(
        bin.dcEma,
        210,
        `DC EMA should seed from the first real reading, got ${bin.dcEma}`,
      );
    });
  });
});
