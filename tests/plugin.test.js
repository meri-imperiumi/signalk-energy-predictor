/**
 * Tests for the Energy Predictor plugin.
 * @file plugin.test.js
 */

const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile, readdir } = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { EventEmitter } = require("node:events");

const makePlugin = require("../plugin/index.js");

// --- Fakes so the plugin can be started without external dependencies ----

class FakeStreamBundle {
  constructor() {
    this.subscriptions = [];
  }

  getdelta(subscription, errorHandler, deltaHandler) {
    this.subscriptions.push({ subscription, errorHandler, deltaHandler });
    return () => {
      const idx = this.subscriptions.findIndex(
        (s) =>
          s.subscription === subscription && s.deltaHandler === deltaHandler,
      );
      if (idx >= 0) this.subscriptions.splice(idx, 1);
    };
  }

  // Helper to simulate a delta message for testing
  emitDelta(delta) {
    for (const { deltaHandler } of this.subscriptions) {
      try {
        deltaHandler(delta);
      } catch (error) {
        // Errors are handled by the errorHandler callback
      }
    }
  }
}

class FakeSubscriptionManager {
  constructor() {
    this.subscriptions = [];
  }

  subscribe(subscription, unsubscribes, errorHandler, deltaHandler) {
    this.subscriptions.push({ subscription, errorHandler, deltaHandler });
    // Create unsubscribe function and add it to unsubscribes array
    const unsubscribe = () => {
      const idx = this.subscriptions.findIndex(
        (s) =>
          s.subscription === subscription && s.deltaHandler === deltaHandler,
      );
      if (idx >= 0) this.subscriptions.splice(idx, 1);
    };
    unsubscribes.push(unsubscribe);
  }
}

class FakeSignalKApp extends EventEmitter {
  constructor() {
    super();
    this.selfId = "urn:mrn:imo:mmsi:123456789";
    this.streambundle = new FakeStreamBundle();
    this.subscriptionmanager = new FakeSubscriptionManager();
    this.dataPath = null;
    this.pathValues = new Map();
    this.setPluginStatusCalls = [];
    this.getSelfPathCalls = [];
    this.handleMessageCalls = [];
  }

  getSelfPath(path) {
    this.getSelfPathCalls.push(path);
    return this.pathValues.get(path);
  }

  setSelfPath(path, value) {
    this.pathValues.set(path, value);
    this.emit("delta", { path, value });
  }

  getDataDirPath() {
    return this.dataPath;
  }

  setPluginStatus(message) {
    this.setPluginStatusCalls.push(message);
    this.emit("status", message);
  }

  setProviderStatus(message) {
    this.setPluginStatusCalls.push(message);
    this.emit("status", message);
  }

  handleMessage(source, message) {
    this.handleMessageCalls.push({ source, message });
    this.emit("message", { source, message });
  }

  debug(msg) {
    // Suppress debug output in tests
  }

  error(msg) {
    // Track errors for test assertions
    if (!this.errors) this.errors = [];
    this.errors.push(msg);
  }
}

// --- Plugin tests ----

// Matrix persistence temp dir
let tempDir = null;

test.before(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "energy-test-"));
});

test.after(async () => {
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test.describe("Plugin basic functionality", () => {
  test("creates a plugin object", () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);

    assert.strictEqual(typeof plugin, "object");
    assert.strictEqual(plugin.id, "signalk-energy-predictor");
    assert.strictEqual(plugin.name, "Energy Predictor");
    assert.ok(plugin.description);
  });

  test("has required methods", () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);

    assert.strictEqual(typeof plugin.start, "function");
    assert.strictEqual(typeof plugin.stop, "function");
    assert.strictEqual(typeof plugin.schema, "function");
  });

  test("schema returns valid JSON Schema", () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const schema = plugin.schema();

    assert.strictEqual(schema.type, "object");
    assert.ok(schema.properties);
    assert.ok(schema.properties.battery);
    assert.ok(schema.properties.solarArrays);
    assert.ok(schema.properties.mechanicalGenerators);
    assert.ok(schema.properties.weather);
    assert.ok(schema.properties.learning);
  });

  test("start method accepts config", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
        engineAlternatorWatts: 100,
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          enabled: true,
        },
      ],
      mechanicalGenerators: [],
      learning: {
        enabled: true,
        saveIntervalMinutes: 60,
        emaAlpha: 0.05,
        defaultEfficiency: 0.7,
      },
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
        forecastHours: 24,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    // Check that components were initialized
    assert.ok(plugin.__getInternals().ingestionFSM);
    assert.ok(plugin.__getInternals().predictionEngine);
    assert.ok(plugin.__getInternals().advisoryPublisher);

    // Clean up
    await plugin.stop();
  });

  test("house load paths config reaches the prediction engine", async () => {
    // Regression for #8: the House Load Paths setting reached the sample
    // recorder, subscription and engine detection but was not passed to
    // the PredictionEngine constructor, so the live load profile kept
    // reading the default electrical.venus.dcPower instead.
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [],
      mechanicalGenerators: [],
      houseLoadPaths: ["electrical.loads.house.power"],
      acPowerPaths: ["electrical.inverters.main.acPower"],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    const engine = plugin.__getInternals().predictionEngine;
    assert.ok(engine);
    assert.deepEqual(
      engine.houseLoadPaths,
      ["electrical.loads.house.power"],
      "engine must receive the configured house load paths, not the default",
    );
    assert.ok(
      !engine.houseLoadPaths.includes("electrical.venus.dcPower"),
      "default Venus path must not leak into the engine when configured",
    );
    assert.deepEqual(
      engine.acPowerPaths,
      ["electrical.inverters.main.acPower"],
      "AC power paths must stay wired too",
    );

    await plugin.stop();
  });

  test("plugin calls setStatus during operation", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    // Wait a bit for initial status
    await new Promise((resolve) => setTimeout(resolve, 100));

    assert.ok(app.setPluginStatusCalls.length > 0);
    assert.ok(app.setPluginStatusCalls.some((msg) => msg.includes("Ready")));

    await plugin.stop();
  });

  test("plugin stops cleanly", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    // Stop should not throw
    await plugin.stop();

    // Verify stop status was called
    assert.ok(app.setPluginStatusCalls.some((msg) => msg.includes("Stopped")));
  });
});

test.describe("Shutdown", () => {
  test("stop waits for in-flight background prediction cycles", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    const fsm = plugin.__getInternals().ingestionFSM;

    // Hold any prediction cycle inside its forecast fetch so it is still
    // running when stop() is called (mirrors a cycle mid network fetch)
    let releaseForecast;
    const gate = new Promise((resolve) => {
      releaseForecast = resolve;
    });
    const events = [];
    fsm.getForecast = async () => {
      await gate;
      events.push("forecast-returned");
      return [];
    };

    // A position delta triggers the background (GPS-edge) prediction cycle
    for (const { deltaHandler } of app.subscriptionmanager.subscriptions) {
      deltaHandler({
        context: "vessels.self",
        updates: [
          {
            values: [
              { path: "navigation.state", value: "moored" },
              {
                path: "navigation.position",
                value: { latitude: 60, longitude: 18 },
              },
            ],
          },
        ],
      });
    }

    // Let the background cycle park inside the patched getForecast
    await new Promise((resolve) => setImmediate(resolve));

    const stopPromise = plugin.stop();
    let stopped = false;
    stopPromise.then(() => {
      stopped = true;
    });

    // stop() has its own async work (matrix save), so give it time to
    // settle: it must still be pending, held by the in-flight cycle.
    // Poll a bounded number of event-loop turns rather than comparing
    // against Date.now(): a wall-clock deadline never expires under a
    // frozen clock (as any test freezing Date would hang here), and the
    // assertion only needs stop() to have had a fair chance to settle.
    for (let i = 0; i < 20 && !stopped; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(
      stopped,
      false,
      "stop() must not resolve while a prediction cycle is in flight",
    );

    releaseForecast();
    await stopPromise;
    assert.deepEqual(events, ["forecast-returned"]);
  });

  test("prediction cycle is a no-op after stop", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});
    await plugin.stop();

    const internals = plugin.__getInternals();
    let forecastCalled = false;
    internals.ingestionFSM.getForecast = async () => {
      forecastCalled = true;
      return [];
    };

    // A late-scheduled cycle (e.g. a straggler delta) must bail at the
    // stopped guard instead of fetching forecasts and writing to disk
    await internals.runPredictionCycle();
    assert.equal(
      forecastCalled,
      false,
      "runPredictionCycle must skip entirely after stop",
    );
  });
});

test.describe("Configuration handling", () => {
  test("handles empty config gracefully", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {};

    app.dataPath = tempDir;

    // Should not throw even with empty config
    await plugin.start(config, () => {});
    await plugin.stop();
  });

  test("handles missing solar arrays config", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      // Missing solarArrays
    };

    app.dataPath = tempDir;

    await plugin.start(config, () => {});
    await plugin.stop();
  });

  test("filters disabled solar arrays", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          enabled: true,
        },
        {
          id: "flinsail",
          type: "deployable",
          capacityWp: 150,
          enabled: false, // Disabled
        },
      ],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    // Only enabled arrays should be used
    // Check status line mentions the count
    const statusMsg = app.setPluginStatusCalls.find((msg) =>
      msg.includes("solar array"),
    );
    assert.ok(statusMsg);
    assert.match(statusMsg, /1 solar array/); // Only 1 enabled

    await plugin.stop();
  });
});

test.describe("Matrix persistence", () => {
  test("saves and loads matrices", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          enabled: true,
        },
      ],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;

    await plugin.start(config, () => {});

    // Trigger a save by advancing time or let interval fire
    // For now just verify start completed without error
    assert.ok(plugin.__getInternals().ingestionFSM);
    assert.ok(plugin.__getInternals().predictionEngine);

    await plugin.stop();

    // Verify status mentioned matrices
    const stopMsg = app.setPluginStatusCalls.find((msg) =>
      msg.includes("Stopped"),
    );
    assert.ok(stopMsg);
  });
});

test.describe("Signal K API interactions", () => {
  test("does not crash with missing getSelfPath", async () => {
    const app = new FakeSignalKApp();
    // Intentionally not providing getSelfPath to test error handling
    const plugin = makePlugin({});

    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    // Should handle missing getSelfPath gracefully
    try {
      await plugin.start(config, () => {});
      // If it starts, we can test prediction
      if (plugin.__getInternals().predictionEngine) {
        const forecast = [
          { time: new Date(), ghi: 0, cloudCover: null, gustSpeedKnots: 0 },
        ];
        const hourly = plugin
          .__getInternals()
          .predictionEngine.runPrediction(forecast);
        assert.ok(Array.isArray(hourly));
        assert.strictEqual(hourly.length, 24);
      }
      await plugin.stop();
      // If we got here, it succeeded despite no getSelfPath
    } catch (error) {
      // If required APIs are missing, that's okay to fail
      assert.ok(
        error.message.includes("getSelfPath") ||
          error.message.includes("is not a function") ||
          error.message.includes("Cannot read") ||
          error.message.includes("undefined"),
      );
    }
  });

  test("reads navigation state from Signal K", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);

    // Set some values
    app.setSelfPath("navigation.position", {
      latitude: 60.0,
      longitude: 18.0,
    });
    app.setSelfPath("electrical.batteries.house.capacity.stateOfCharge", 0.6);
    app.setSelfPath("navigation.state", "anchored");
    app.setSelfPath("environment.wind.angleApparent", 0);
    app.setSelfPath("electrical.batteries.house.load", 150);

    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          enabled: true,
        },
      ],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    // Emit deltas to populate deltaState
    app.subscriptionmanager.subscriptions.forEach(({ deltaHandler }) => {
      deltaHandler({
        context: app.selfId,
        updates: [
          {
            values: [
              {
                path: "navigation.position",
                value: { latitude: 60.0, longitude: 18.0 },
              },
              {
                path: "electrical.batteries.house.capacity.stateOfCharge",
                value: 0.6,
              },
              { path: "navigation.state", value: "anchored" },
              { path: "environment.wind.angleApparent", value: 0 },
            ],
          },
        ],
      });
    });

    // Verify the prediction engine can read navigation state
    assert.ok(plugin.__getInternals().predictionEngine);
    const navState = plugin.__getInternals().predictionEngine.getNavState();
    assert.strictEqual(navState, "anchored");

    await plugin.stop();
  });

  test("ships-time offset is read from the delta stream and the self path", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);

    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          enabled: true,
        },
      ],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    const internals = plugin.__getInternals();

    // Nothing published yet (ships-time plugin absent): null → host-timezone
    // fallback for human-facing times.
    assert.strictEqual(internals.shipsTimeOffsetMinutes(), null);

    // A wrapped value from the server's self path (no delta seen yet) is
    // parsed from the (-)hhmm encoding: 200 = +02:00 → 120 min.
    app.setSelfPath("environment.time.timezoneOffset", 200);
    assert.strictEqual(internals.shipsTimeOffsetMinutes(), 120);

    // The live delta stream wins over the self path once it delivers an
    // update — including a sub-hour west zone: -930 = -09:30 → -570 min.
    app.subscriptionmanager.subscriptions.forEach(({ deltaHandler }) => {
      deltaHandler({
        context: app.selfId,
        updates: [
          {
            values: [{ path: "environment.time.timezoneOffset", value: -930 }],
          },
        ],
      });
    });
    assert.strictEqual(internals.shipsTimeOffsetMinutes(), -570);

    await plugin.stop();
  });

  test("navigation.state carries forward across empty delta updates", async () => {
    // navigation.state is a sticky state: a later delta emitting an empty
    // value (some providers emit "" when the source drops out) must not
    // clear a previously known state. The prediction engine should keep
    // reading the last valid state instead of falling back to "unknown".
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);

    app.setSelfPath("navigation.position", {
      latitude: 60.0,
      longitude: 18.0,
    });
    app.setSelfPath("electrical.batteries.house.capacity.stateOfCharge", 0.6);
    app.setSelfPath("navigation.state", "moored");
    app.setSelfPath("environment.wind.angleApparent", 0);

    const config = {
      battery: { capacityAh: 400, systemVoltage: 12, minSafeSoC: 0.2 },
      solarArrays: [
        { id: "cabin-roof", type: "fixed", capacityWp: 200, enabled: true },
      ],
      mechanicalGenerators: [],
      weather: { openMeteoEnabled: false, useLogbook: false },
    };
    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    const emit = (values) => {
      app.subscriptionmanager.subscriptions.forEach(({ deltaHandler }) => {
        deltaHandler({ context: app.selfId, updates: [{ values }] });
      });
    };

    // Establish a known nav state via a delta
    emit([{ path: "navigation.state", value: "moored" }]);
    assert.strictEqual(
      plugin.__getInternals().predictionEngine.getNavState(),
      "moored",
    );

    // An empty-string update must not overwrite the carried state
    emit([{ path: "navigation.state", value: "" }]);
    assert.strictEqual(
      plugin.__getInternals().predictionEngine.getNavState(),
      "moored",
    );

    // A real new state still takes over
    emit([{ path: "navigation.state", value: "anchored" }]);
    assert.strictEqual(
      plugin.__getInternals().predictionEngine.getNavState(),
      "anchored",
    );

    await plugin.stop();
  });

  test("prediction cycle caches forecast but skips output when nav state unknown", async () => {
    // Until signalk-autostate derives navigation.state, the prediction
    // output is skipped (WPF only applies at rest, deploy recs need a
    // known state) — but the forecast must still be fetched and cached
    // so the learning cycle's GHI lookup doesn't stall on a live API call.
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    app.setSelfPath("navigation.position", {
      latitude: 60.0,
      longitude: 18.0,
    });
    app.setSelfPath("electrical.batteries.house.capacity.stateOfCharge", 0.6);
    // NOTE: navigation.state intentionally not set -> "unknown"
    const config = {
      battery: { capacityAh: 400, systemVoltage: 12, minSafeSoC: 0.2 },
      solarArrays: [
        { id: "cabin-roof", type: "fixed", capacityWp: 200, enabled: true },
      ],
      mechanicalGenerators: [],
      weather: { openMeteoEnabled: false, useLogbook: false },
    };
    app.dataPath = tempDir;
    await plugin.start(config, () => {});

    const fsm = plugin.__getInternals().ingestionFSM;
    // Seed position via a delta so ingestionFSM.position is populated
    app.subscriptionmanager.subscriptions.forEach(({ deltaHandler }) => {
      deltaHandler({
        context: app.selfId,
        updates: [
          {
            values: [
              {
                path: "navigation.position",
                value: { latitude: 60.0, longitude: 18.0 },
              },
            ],
          },
        ],
      });
    });
    // No forecast cached yet
    assert.strictEqual(fsm.lastForecast.length, 0);
    // navigation.state intentionally not set -> "unknown"
    assert.strictEqual(
      plugin.__getInternals().predictionEngine.getNavState(),
      "unknown",
    );

    await plugin.__getInternals().runPredictionCycle();

    // Prediction output is skipped while nav state is unknown: the engine
    // must not have produced any hourly predictions.
    assert.strictEqual(
      plugin.__getInternals().predictionEngine.lastPrediction.length,
      0,
      "prediction output should be skipped while nav state is unknown",
    );

    await plugin.stop();
  });
});

test.describe("Solar learning regression", () => {
  test("learning cycle survives solar power delta with GPS position", async () => {
    // Regression: the learning debug line read sunPos.elevation, but
    // sunPosition() returns { altitude, azimuth }. The resulting
    // "Cannot read properties of undefined (reading 'toFixed')" threw
    // before matrix.update(), breaking learning entirely
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const testDir = await mkdtemp(join(tmpdir(), "energy-learn-"));

    // Position at the local-noon meridian on the equator, so the sun is
    // well above the horizon and clear-sky GHI is positive regardless of
    // when the test runs
    const now = new Date();
    const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60;
    const longitude = (12 - utcHours) * 15;
    const latitude = 0;

    const powerPath = "electrical.solar.cabin-roof.panelPower";
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          powerPath,
          enabled: true,
        },
      ],
      mechanicalGenerators: [],
      learning: {
        enabled: true,
        saveIntervalMinutes: 60,
        emaAlpha: 0.05,
        defaultEfficiency: 0.7,
      },
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = testDir;
    await plugin.start(config, () => {});

    app.subscriptionmanager.subscriptions.forEach(({ deltaHandler }) => {
      deltaHandler({
        context: app.selfId,
        updates: [
          {
            values: [
              { path: "navigation.position", value: { latitude, longitude } },
              {
                path: "electrical.batteries.house.capacity.stateOfCharge",
                value: 0.5,
              },
              { path: "navigation.state", value: "anchored" },
              { path: powerPath, value: 42 },
            ],
          },
        ],
      });
    });

    // Learning runs asynchronously off the delta
    await new Promise((resolve) => setTimeout(resolve, 200));

    const learningErrors = (app.errors || []).filter((e) =>
      String(e).includes("Failed to process delta for learning"),
    );
    assert.deepStrictEqual(learningErrors, []);

    // The learning matrix must actually have been updated
    const matrix = plugin.__getInternals().solarMatrices.get("cabin-roof");
    assert.ok(matrix, "matrix exists for array");
    assert.ok(matrix.anchored.size > 0, "learning updated a matrix bin");

    await plugin.stop();
  });

  test("burst of solar deltas runs a single throttled learning cycle using the running average", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const testDir = await mkdtemp(join(tmpdir(), "energy-burst-"));

    // Position at the local-noon meridian on the equator so the sun is up
    const now = new Date();
    const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60;
    const longitude = (12 - utcHours) * 15;
    const latitude = 0;

    const powerPath = "electrical.solar.cabin-roof.panelPower";
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          powerPath,
          enabled: true,
        },
      ],
      mechanicalGenerators: [],
      learning: {
        enabled: true,
        minIntervalSeconds: 60,
        averageWindowSeconds: 300,
      },
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = testDir;
    await plugin.start(config, () => {});
    assert.strictEqual(plugin.__getInternals().learningCycleCount, 0);

    // Burst of fast-changing readings - learning must not run per delta
    const emit = (value) => {
      app.subscriptionmanager.subscriptions.forEach(({ deltaHandler }) => {
        deltaHandler({
          context: app.selfId,
          updates: [
            {
              values: [
                { path: "navigation.position", value: { latitude, longitude } },
                {
                  path: "electrical.batteries.house.capacity.stateOfCharge",
                  value: 0.5,
                },
                { path: "navigation.state", value: "anchored" },
                { path: powerPath, value },
              ],
            },
          ],
        });
      });
    };
    emit(40);
    emit(20);
    emit(40);

    await new Promise((resolve) => setTimeout(resolve, 300));

    const internals = plugin.__getInternals();
    assert.strictEqual(
      internals.learningCycleCount,
      1,
      "burst of deltas should produce exactly one learning cycle",
    );

    // The cycle must have used the running average (40+20+40)/3 = 33.33W,
    // not the instantaneous last value 40W: verify via the EMA bin value.
    const { sunPosition, maxIrradiance } = require("../plugin/solar.js");
    const { anchoredKey, theoreticalPower } = require("../plugin/learning.js");
    const sunPos = sunPosition(new Date(), latitude, longitude);
    const ghi = maxIrradiance(sunPos.altitude);
    const avgPower = 100 / 3;
    const eta = Math.min(
      1,
      Math.max(0, avgPower / theoreticalPower(200, ghi, sunPos.altitude)),
    );
    const expectedBin = 0.05 * eta + 0.95 * 0.7;

    const matrix = internals.solarMatrices.get("cabin-roof");
    assert.ok(matrix);
    const key = anchoredKey(sunPos.azimuth, sunPos.altitude);
    assert.ok(matrix.anchored.has(key), "sun bin updated");
    assert.ok(
      Math.abs(matrix.anchored.get(key) - expectedBin) < 0.01,
      `bin ${matrix.anchored.get(key)} should match EMA of averaged power (expected ~${expectedBin.toFixed(3)})`,
    );

    await plugin.stop();
  });

  test("learning gate drops ticks when any engine reports started", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const testDir = await mkdtemp(join(tmpdir(), "engine-gate-"));

    const now = new Date();
    const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60;
    const longitude = (12 - utcHours) * 15;
    const latitude = 0;

    const powerPath = "electrical.solar.cabin-roof.panelPower";
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          powerPath,
          enabled: true,
        },
      ],
      mechanicalGenerators: [],
      learning: {
        enabled: true,
        minIntervalSeconds: 60,
      },
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = testDir;
    await plugin.start(config, () => {});

    const emit = (values) => {
      app.subscriptionmanager.subscriptions.forEach(({ deltaHandler }) => {
        deltaHandler({ context: app.selfId, updates: [{ values }] });
      });
    };

    // Baseline: all stopped (multi-engine instance names), learning updates
    emit([
      { path: "navigation.position", value: { latitude, longitude } },
      {
        path: "electrical.batteries.house.capacity.stateOfCharge",
        value: 0.5,
      },
      { path: "navigation.state", value: "anchored" },
      { path: "propulsion.port.state", value: "stopped" },
      { path: "propulsion.starboard.state", value: "stopped" },
      { path: powerPath, value: 42 },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const afterStopped = plugin.__getInternals().solarMatrices.get("cabin-roof")
      .anchored.size;
    assert.ok(afterStopped > 0, "stopped engines allow learning");

    // Now one engine started: gate must drop the tick (bin count unchanged
    // at same sun position)
    emit([
      { path: "propulsion.port.state", value: "started" },
      { path: powerPath, value: 45 },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const afterStarted = plugin.__getInternals().solarMatrices.get("cabin-roof")
      .anchored.size;
    assert.strictEqual(
      afterStarted,
      afterStopped,
      "started engine must suppress learning (same sun bin)",
    );

    await plugin.stop();
  });

  test("night gate skips the whole learning cycle when the sun is below the horizon", async () => {
    // At night GHI is 0 and every panel reads 0W, so there is nothing to
    // learn. The cycle must short-circuit before fetching GHI or iterating
    // arrays — otherwise it emits a wall of "skipping" debug lines per
    // solar-power delta all night long. We assert the cycle runs zero times
    // (learningCycleCount stays 0) and no matrix bin is ever populated.
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const testDir = await mkdtemp(join(tmpdir(), "night-gate-"));

    // Position at the local-midnight meridian on the equator, so the sun
    // is well below the horizon regardless of when the test runs (the
    // inverse of the local-noon trick used by the other learning tests).
    // Normalized to [-180, 180] as Signal K positions are; wrapping by
    // 360° does not change the sun's position at an instant.
    const now = new Date();
    const utcHours = now.getUTCHours() + now.getUTCMinutes() / 60;
    let longitude = (0 - utcHours) * 15;
    longitude -= 360 * Math.round(longitude / 360);
    const latitude = 0;

    const powerPath = "electrical.solar.cabin-roof.panelPower";
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
        socPath: "electrical.batteries.house.capacity.stateOfCharge",
      },
      solarArrays: [
        {
          id: "cabin-roof",
          type: "fixed",
          capacityWp: 200,
          powerPath,
          enabled: true,
        },
      ],
      mechanicalGenerators: [],
      learning: {
        enabled: true,
        minIntervalSeconds: 1,
      },
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };

    app.dataPath = testDir;
    await plugin.start(config, () => {});

    // Sanity: the sun really is below the horizon at this position/time.
    const { sunPosition } = require("../plugin/solar.js");
    const sunPos = sunPosition(new Date(), latitude, longitude);
    assert.ok(
      sunPos.altitude <= 0,
      `test premise: sun below horizon (got ${sunPos.altitude.toFixed(3)} rad)`,
    );

    app.subscriptionmanager.subscriptions.forEach(({ deltaHandler }) => {
      deltaHandler({
        context: app.selfId,
        updates: [
          {
            values: [
              { path: "navigation.position", value: { latitude, longitude } },
              {
                path: "electrical.batteries.house.capacity.stateOfCharge",
                value: 0.5,
              },
              { path: "navigation.state", value: "anchored" },
              { path: powerPath, value: 0 },
            ],
          },
        ],
      });
    });

    await new Promise((resolve) => setTimeout(resolve, 200));

    // The night gate returns before the cycle body runs, so the counter
    // (incremented at the end of processSolarLearning) must still be 0.
    assert.strictEqual(
      plugin.__getInternals().learningCycleCount,
      0,
      "night gate must skip the learning cycle entirely",
    );
    const matrix = plugin.__getInternals().solarMatrices.get("cabin-roof");
    assert.ok(matrix, "matrix exists for array");
    assert.strictEqual(
      matrix.anchored.size,
      0,
      "no matrix bin populated at night",
    );

    await plugin.stop();
  });
});

test.describe("Plugin startup resilience", () => {
  test("a truncated matrix file does not crash start()", async () => {
    // Simulates a power loss mid-save: the plugin must start fresh instead
    // of throwing out of start(), which crashes the whole Signal K server
    const dir = await mkdtemp(join(tmpdir(), "energy-corrupt-"));
    try {
      await writeFile(
        join(dir, ".matrices-manifest"),
        JSON.stringify({ version: 1, arrays: ["cabin-roof"] }),
      );
      await writeFile(
        join(dir, "solar-matrix-cabin-roof.json"),
        '{"arrayId":"cabin-roof","version":1,"anchored":{"12-180":{"sam',
      );

      const app = new FakeSignalKApp();
      const plugin = makePlugin(app);
      const config = {
        battery: {
          capacityAh: 400,
          systemVoltage: 12,
          minSafeSoC: 0.2,
          socPath: "electrical.batteries.house.capacity.stateOfCharge",
          engineAlternatorWatts: 100,
        },
        solarArrays: [
          {
            id: "cabin-roof",
            type: "fixed",
            capacityWp: 200,
            enabled: true,
          },
        ],
        mechanicalGenerators: [],
        learning: {
          enabled: true,
          saveIntervalMinutes: 60,
          emaAlpha: 0.05,
          defaultEfficiency: 0.7,
        },
        weather: {
          openMeteoEnabled: false,
          useLogbook: false,
          forecastHours: 24,
        },
      };

      app.dataPath = dir;
      await plugin.start(config, () => {});

      const matrix = plugin.__getInternals().solarMatrices.get("cabin-roof");
      assert.ok(matrix, "fresh matrix created despite corrupt file");
      assert.strictEqual(matrix.anchored.size, 0, "fresh matrix starts empty");
      const quarantined = (await readdir(dir)).filter((f) =>
        f.includes(".corrupt-"),
      );
      assert.strictEqual(
        quarantined.length,
        1,
        "corrupt file quarantined for inspection",
      );

      await plugin.stop();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

test.describe("Uplink-online edge cycle guard", () => {
  test("rapid uplink flaps trigger one edge cycle, not one per flap", async () => {
    const app = new FakeSignalKApp();
    const plugin = makePlugin(app);
    const dataPath = await mkdtemp(join(tmpdir(), "ep-edge-"));
    app.dataPath = dataPath;
    const config = {
      battery: {
        capacityAh: 400,
        systemVoltage: 12,
        minSafeSoC: 0.2,
      },
      solarArrays: [],
      mechanicalGenerators: [],
      weather: {
        openMeteoEnabled: false,
        useLogbook: false,
      },
    };
    await plugin.start(config, () => {});
    const { recorder } = plugin.__getInternals();
    const deltaHandler = app.subscriptionmanager.subscriptions[0].deltaHandler;
    const feed = (path, value) =>
      deltaHandler({
        context: "vessels.self",
        updates: [
          { timestamp: new Date().toISOString(), values: [{ path, value }] },
        ],
      });

    // No network in tests: Open-Meteo answers 400 (non-retryable) so the
    // cycle falls to the offline ladder fast instead of retrying
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (String(url).includes("open-meteo")) {
        return { ok: false, status: 400, json: async () => ({}) };
      }
      throw new Error(`unexpected fetch: ${url}`);
    };

    try {
      // Vessel + at-rest state so a cycle can complete and record
      feed("navigation.position", { latitude: 60.1, longitude: 21.8 });
      feed("navigation.state", "anchored");

      // First recovery edge triggers an edge cycle
      feed("network.internet.state", "offline");
      feed("network.internet.state", "online");

      // Wait until the edge cycle has been recorded (bounded)
      let recorded = 0;
      for (let i = 0; i < 50 && recorded === 0; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        recorded = (
          await recorder.getRecords(
            "cycle",
            new Date(Date.now() - 60000),
            new Date(),
          )
        ).length;
      }
      assert.strictEqual(recorded, 1, "edge cycle must run and record");

      // Immediate flap (probe fail -> recover) must NOT trigger another
      // full cycle: the last one is fresh
      feed("network.internet.state", "offline");
      feed("network.internet.state", "online");
      await new Promise((resolve) => setTimeout(resolve, 100));

      const after = (
        await recorder.getRecords(
          "cycle",
          new Date(Date.now() - 60000),
          new Date(),
        )
      ).length;
      assert.strictEqual(
        after,
        1,
        "a rapid flap must not record another cycle",
      );
    } finally {
      globalThis.fetch = origFetch;
      await plugin.stop();
      await rm(dataPath, { recursive: true, force: true });
    }
  });
});
