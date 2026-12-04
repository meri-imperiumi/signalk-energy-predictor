/**
 * Signal K Predictive Energy Management Plugin.
 *
 * Offline-first incremental learning for solar/wind yield efficiency prediction.
 * Provides 24-hour energy balance forecasts and actionable advisories.
 *
 * @file index.js
 */

/** @typedef {import("@signalk/server-api").ServerAPI} ServerAPI */
/** @typedef {import("@signalk/server-api").Plugin} Plugin */

const { IngestionFSM, Tier, isDegenerateForecast } = require("./ingestion.js");
const { SolarMatrix, normalizeControllerMode } = require("./learning.js");
const {
  WindProtectionStore,
  sectorFromDeg,
  isNight: wpfIsNight,
  toForecastReference,
  toDeviceHeight,
  DEFAULT_FACTOR,
  DEFAULT_ANEMOMETER_HEIGHT_M,
  DEFAULT_DEVICE_HEIGHT_M,
  DEFAULT_ROUGHNESS_LENGTH,
  SOURCE_NONE,
} = require("./wind-protection.js");
const matrixModule = require("./matrix.js");
const {
  PredictionEngine,
  toNumber,
  toKnots,
  unwrapPosition,
  KN_TO_MS,
} = require("./prediction.js");
const {
  AdvisoryPublisher,
  AdvisoryType,
  formatWindowTime,
} = require("./advisory.js");
const { offsetMinutesFromHhmm } = require("./format.js");
const { StateConfidence } = require("./urgency.js");
const {
  buildPluginSchema,
  parseManufacturerCurve,
  getActiveCapacity,
  getDisplayName,
  validateConfig,
  DEFAULT_AC_POWER_PATHS,
  DEFAULT_HOUSE_LOAD_PATHS,
  getAcPowerPaths,
  getHouseLoadPaths,
} = require("./schema.js");
const {
  detectEngineCharging,
  detectAlternatorChargerActive,
} = require("./combustion.js");
const { sunPosition } = require("./solar.js");
const { formatWh } = require("./format.js");
const { RecordStore } = require("./storage.js");
const { migrateNdjsonRecordings } = require("./storage-migrate.js");
const { loadActivePolarModel } = require("./polar.js");
const {
  detectSolarArrayState,
  detectGeneratorState,
  sustainedStowEvidenceMs,
  windStowConfirmKnots,
  hydroStowConfirmKnots,
  STOW_INFERENCE_MIN_SUN_ALT_RAD,
  STOW_EVIDENCE_MIN_MS,
  STOW_EVIDENCE_GAP_MS,
} = require("./deploy-state.js");
const { registerApiRoutes } = require("./api.js");
const openApiSpec = require("../schema/openapi.json");

/**
 * Matches propulsion instance paths, e.g. `propulsion.main.state`.
 * Instance names follow the signalk-autostate convention (letters/digits).
 */
const PROPULSION_STATE_RE = /^propulsion\.([A-Za-z0-9]+)\.state$/;
const PROPULSION_REVOLUTIONS_RE = /^propulsion\.([A-Za-z0-9]+)\.revolutions$/;

/**
 * Detects whether any engine is running from per-instance propulsion
 * values, mirroring signalk-autostate's detection: an engine counts as
 * running when its `state` is `started`, or when `revolutions` > 0 (not
 * all engines instrument state). Multi-engine vessels (catamarans, larger
 * power boats) are handled by scanning all instances.
 *
 * When no propulsion instrumentation exists at all (a Victron-only boat
 * has no `propulsion.*` paths), the battery shunt takes over: net
 * charging beyond the measured renewables is the alternator's signature
 * (see {@link detectEngineCharging}). Without it, motoring is invisible
 * to the model — the ideal track shows a deficit while the alternator
 * bulk-charges the bank, and load samples clamp to 0 W during charging.
 * Either signal firing means "a combustion source is active" (a genset
 * charger reads the same); propulsion instrumentation, when present,
 * can still veto with a definite "stopped".
 *
 * @param {Map<string, unknown>} pathValues - Path → value map (delta state)
 * @param {Array<string>} [renewablePowerPaths] - Configured wind/hydro
 *        power paths (their output flows through the shunt and must be
 *        subtracted; solar is already added back by Venus into dcPower)
 * @param {Array<object>} [engines] - Configured engines (for the
 *        alternator charger mode/power paths)
 * @param {Array<string>} [houseLoadPaths] - Configured DC house load
 *        paths with the Venus dcPower meaning (shunt + solar); summed
 *        for the shunt-signature fallback
 * @returns {boolean|null} true if any engine runs, false if all stopped, null if unknown
 */
function detectEngineRunning(
  pathValues,
  renewablePowerPaths = [],
  engines = [],
  houseLoadPaths = DEFAULT_HOUSE_LOAD_PATHS,
) {
  let anyRunning = false;
  let anySignal = false;

  for (const [path, value] of pathValues) {
    if (value == null) {
      continue;
    }
    const stateMatch = PROPULSION_STATE_RE.exec(path);
    if (stateMatch) {
      anySignal = true;
      if (value === "started") {
        anyRunning = true;
      }
      continue;
    }
    const revMatch = PROPULSION_REVOLUTIONS_RE.exec(path);
    if (revMatch) {
      const rpm = toNumber(value);
      if (rpm != null) {
        anySignal = true;
        if (rpm > 0) {
          anyRunning = true;
        }
      }
    }
  }

  if (anyRunning) return true;

  // Alternator/DC-DC charger evidence from the configured engines: an
  // active charging mode (bulk/absorption/float — the mode stays truthful
  // when a DC-DC charger tapers late in the charge) or positive output
  // marks the engine as running. Checked before the shunt signature —
  // a direct measurement beats an inference.
  for (const engine of engines) {
    const charger = detectAlternatorChargerActive(engine, (p) =>
      pathValues.get(p),
    );
    if (charger === true) return true;
    if (charger === false) return false;
  }

  // Shunt signature: the alternator out-producing the house load. Only
  // consulted when the propulsion scan found nothing — a definite
  // "stopped" from instrumentation wins over an ambiguous shunt reading
  // (which a genset charger or battery charger could also produce).
  if (!anySignal) {
    // Venus dcPower semantics (shunt + solar), summed over the configured
    // house load paths; a missing reading contributes nothing, and only
    // an all-paths-missing count means "no readable shunt balance"
    let dcPowerW = null;
    for (const path of houseLoadPaths) {
      const v = toNumber(pathValues.get(path));
      if (v != null) {
        dcPowerW = (dcPowerW ?? 0) + v;
      }
    }
    const charging = detectEngineCharging({
      dcPowerW,
      unaccountedChargingW: renewablePowerPaths.reduce((sum, path) => {
        const w = toNumber(pathValues.get(path));
        return w != null && w > 0 ? sum + w : sum;
      }, 0),
      shorePowerConnected: isTruthySignal(
        pathValues.get("electrical.shore.power.connected"),
      ),
    });
    if (charging === true) return true;
    if (charging === false && dcPowerW != null) {
      // A readable shunt balance with no combustion charging is a
      // definite "no engine" on boats without instrumentation.
      return false;
    }
  }

  return anySignal ? anyRunning : null;
}

/**
 * Unwraps a Signal K boolean-ish value (bare boolean, "true"/"false"
 * string, or a `{value}` wrapper) to a boolean. Null-ish stays null.
 *
 * @param {unknown} v
 * @returns {boolean}
 */
function isTruthySignal(v) {
  if (v && typeof v === "object" && "value" in v) v = v.value;
  if (v === true) return true;
  if (typeof v === "string" && v.toLowerCase() === "true") return true;
  return false;
}

/**
 * Checks whether a forecast surplus window is currently active.
 *
 * Used by the consumption-learning gate (LoadProfile's isSurplusActive
 * detector): ticks inside the window are elective-load time, not baseline
 * consumption, and must not be learned.
 *
 * @param {{from: Date, to: Date}|null} window - Last surplus window
 *        (from findSurplusOpportunity), or null when none is forecast
 * @param {Date} [now] - Current time (defaults to now; injectable for tests)
 * @returns {boolean} True when now is within [from, to] inclusive
 */
function isInSurplusWindow(window, now = new Date()) {
  if (!window) return false;
  const t = now.getTime();
  return t >= window.from.getTime() && t <= window.to.getTime();
}

/**
 * Builds the recorded `advisories` list for a prediction cycle from the
 * surplus/deficit/stowage opportunities. Each entry carries a stable
 * `type` ("surplus"/"engine"/"stowage"), the cycle timestamp, a
 * human-readable message mirroring the Signal K notification text, and —
 * for the surplus advisory — the structured window data plus a list of
 * elective-load suggestions the webapp can render in more detail than the
 * terse notification.
 *
 * Deficit is represented by the combustion run advisories (run the
 * genset/engine to avoid a flat bank, #11); surplus by the
 * surplus-opportunity advisory. `null` opportunities are omitted
 * (nothing to record).
 *
 * @param {object} opts
 * @param {{surplusWh: number, from: Date, to: Date, suggestedLoadW: number}|null} opts.surplusOpportunity
 * @param {Array<{id: string, name: string, type: "genset"|"engine", recommendedState: string, reason: string, runHours: number|null, windowStart: Date|null, windowEnd: Date|null}>} [opts.combustionRecommendations=[]] -
 *        Combustion-source recommendations (#11); "deployed" entries
 *        (run suggestions) become recorded advisories
 * @param {{hour: number, reason: string}|null} opts.stowageOpportunity
 * @param {Array<{name: string, watts: number, statePath?: string, onValues?: string}>} [opts.opportunisticLoads=[]] -
 *        Configured elective loads; those already running are skipped
 * @param {((load: object) => boolean)|null} [opts.isLoadRunning=null] -
 *        Predicate from `AdvisoryPublisher.isLoadRunning`; null treats
 *        all loads as not-running (always suggested)
 * @param {number|null} [opts.localOffsetMinutes=null] - Ship's-time UTC
 *        offset (min) for human-facing times; null uses host timezone
 * @returns {Array<{type: string, time: string, message: string}>}
 */
function buildCycleAdvisories({
  surplusOpportunity,
  combustionRecommendations = [],
  stowageOpportunity,
  opportunisticLoads = [],
  isLoadRunning = null,
  localOffsetMinutes = null,
}) {
  const now = new Date().toISOString();
  const advisories = [];
  if (surplusOpportunity) {
    const from = formatWindowTime(
      surplusOpportunity.from,
      undefined,
      localOffsetMinutes,
    );
    const to = formatWindowTime(
      surplusOpportunity.to,
      surplusOpportunity.from,
      localOffsetMinutes,
    );
    let message = `${formatWh(surplusOpportunity.surplusWh)} surplus available ${from}-${to}`;
    if (surplusOpportunity.suggestedLoadW > 0) {
      message += ` (~${surplusOpportunity.suggestedLoadW}W sustained)`;
    }
    // Elective-load suggestions: the surplus could run each configured
    // load (if it isn't already running) for `surplusWh / watts` hours,
    // capped by the window length so we don't suggest running a load past
    // the moment the bank stops being full.
    const windowHours =
      (surplusOpportunity.to.getTime() - surplusOpportunity.from.getTime()) /
      (3600 * 1000);
    const loads = (opportunisticLoads || [])
      .filter((load) => !isLoadRunning?.(load))
      .filter((load) => load.watts > 0)
      .map((load) => {
        const runHours = Math.min(
          windowHours,
          surplusOpportunity.surplusWh / load.watts,
        );
        return {
          name: load.name,
          watts: load.watts,
          runHours: Math.round(runHours * 10) / 10,
        };
      });
    advisories.push({
      type: AdvisoryType.SURPLUS_OPPORTUNITY,
      time: surplusOpportunity.from.toISOString(),
      message,
      surplusWh: surplusOpportunity.surplusWh,
      from: surplusOpportunity.from.toISOString(),
      to: surplusOpportunity.to.toISOString(),
      sustainedW: surplusOpportunity.suggestedLoadW,
      loads,
    });
  }
  for (const rec of combustionRecommendations) {
    // Only run suggestions are recorded as advisories; "stop" (batch
    // complete) and no-recommendation states are lifecycle, not events.
    if (rec.recommendedState !== "deployed" || rec.runHours == null) {
      continue;
    }
    const start = formatWindowTime(
      rec.windowStart,
      undefined,
      localOffsetMinutes,
    );
    const end = formatWindowTime(rec.windowEnd, undefined, localOffsetMinutes);
    const noun = rec.type === "genset" ? "genset" : rec.name || "engine";
    // "Load it well": engines and gensets dislike running unloaded, so
    // suggest concurrent opportunistic loads (watermaker, water heater —
    // the #7 list) that fit within the source's output. A load bigger
    // than the source would drain the bank it's trying to charge.
    const windowHours =
      (rec.windowEnd.getTime() - rec.windowStart.getTime()) / 3600000;
    const loads = (opportunisticLoads || [])
      .filter((load) => !isLoadRunning?.(load))
      .filter((load) => load.watts > 0 && load.watts <= rec.watts)
      .map((load) => ({
        name: load.name,
        watts: load.watts,
        runHours: Math.round(windowHours * 10) / 10,
      }));
    advisories.push({
      type:
        rec.type === "genset"
          ? AdvisoryType.GENSET_RUN
          : AdvisoryType.ENGINE_RUN,
      sourceId: rec.id,
      time: rec.windowStart.toISOString(),
      message: `Run ${noun} for ${rec.runHours}h between ${start}-${end} to avoid low battery`,
      engineHours: rec.runHours,
      windowStart: rec.windowStart.toISOString(),
      windowEnd: rec.windowEnd.toISOString(),
      loads,
    });
  }
  if (stowageOpportunity) {
    advisories.push({
      type: AdvisoryType.STOW_SOON,
      time: now,
      message: `Stow hydrogenerators in ${stowageOpportunity.hour}h to reduce drag - ${stowageOpportunity.reason}`,
      inHours: stowageOpportunity.hour,
      reason: stowageOpportunity.reason,
    });
  }
  return advisories;
}

/**
 * Default configuration values.
 */
const DEFAULT_CONFIG = {
  // Hourly: the forecast itself is hourly-resolution data, so recalculating
  // more often burns server CPU without sharpening the predictions
  updateIntervalMinutes: 60,
  battery: {
    capacityAh: 400,
    systemVoltage: 12,
    minSafeSoC: 0.2,
    socPath: "electrical.batteries.house.capacity.stateOfCharge",
    // Legacy single-alternator setting (pre-#11 configs); normalized into
    // a default "main" engine by getActiveEngines when no engines array
    // is configured.
    engineAlternatorWatts: 100,
  },
  acPowerPaths: DEFAULT_AC_POWER_PATHS,
  solarArrays: [],
  mechanicalGenerators: [],
  engines: [],
  gensets: [],
  learning: {
    enabled: true,
    // Infrequent: saves are pure persistence (EMAs re-learn quickly) and
    // each one serializes every matrix + store to flash
    saveIntervalMinutes: 120,
    emaAlpha: 0.05,
    defaultEfficiency: 0.7,
    // Learning SoC gate: drop ticks at or above this state of charge
    // (controller may be limiting near full). Raise for LiFePO4.
    maxSoc: 0.8,
  },
  weather: {
    preferredProvider: "",
    openMeteoEnabled: true,
    useLogbook: true,
    forecastHours: 48,
    forecastCacheHours: 24,
  },
};

/**
 * Paths to subscribe to from Signal K.
 */
const SUBSCRIPTION_PATHS = [
  "navigation.state",
  "navigation.position",
  // Ship's time (onboard timezone offset, (-)hhmm encoding) published by
  // @meri-imperiumi/signalk-ships-time. Human-facing notification times
  // and the advisory dedup's local calendar day key on this.
  "environment.time.timezoneOffset",
  "navigation.headingTrue",
  "navigation.speedThroughWater",
  "navigation.courseOverGroundTrue",
  "environment.wind.angleApparent",
  "environment.wind.speedApparent",
  "environment.wind.speedOverGround",
  "environment.wind.speedTrue",
  "environment.wind.directionTrue",
  "electrical.batteries.house.capacity.stateOfCharge",
  "electrical.shore.power.connected",
  "navigation.speedOverGround",
  "propulsion.*.state",
  "propulsion.*.revolutions",
  "network.internet.state",
  "polars.activePolar",
  "polars.performanceFactor",
];

/**
 * Overridable dependencies for testing.
 */
const deps = {
  SolarMatrix,
  IngestionFSM,
  PredictionEngine,
  AdvisoryPublisher,
  Recorder: RecordStore,
  migrateNdjsonRecordings,
  registerApiRoutes,
  loadMatrices: matrixModule.loadAllMatrices,
  saveMatrices: matrixModule.saveMatrices,
  loadLoadProfile: matrixModule.loadLoadProfile,
  saveLoadProfile: matrixModule.saveLoadProfile,
  loadWindProtection: matrixModule.loadWindProtection,
  saveWindProtection: matrixModule.saveWindProtection,
  WindProtectionStore,
  validateConfig,
};

/**
 * Main plugin function.
 *
 * @param {ServerAPI} app - Signal K server API
 * @returns {Plugin} Plugin instance
 */
module.exports = (app) => {
  /** @type {Map<string, SolarMatrix>} */
  const solarMatrices = new Map();

  /** @type {WindProtectionStore|null} */
  let windProtection = null;

  /** @type {IngestionFSM|null} */
  let ingestionFSM = null;

  /** @type {PredictionEngine|null} */
  let predictionEngine = null;

  /** @type {AdvisoryPublisher|null} */
  let advisoryPublisher = null;

  /** Last forecast surplus window, for the consumption-learning gate */
  let lastSurplusWindow = null;

  /** @type {Recorder|null} */
  let recorder = null;

  /** @type {number|null} */
  let updateIntervalId = null;

  /** @type {number|null} */
  let saveIntervalId = null;

  /** @type {number|null} */
  let sampleIntervalId = null;

  /** @type {number|null} */
  let initialPredictionTimer = null;

  /**
   * Set while the plugin is stopped: background prediction cycles check it
   * before starting (and mid-cycle) so no cycle outlives `stop()`.
   * @type {boolean}
   */
  let pluginStopped = false;

  /**
   * In-flight background prediction cycles, so `stop()` can wait for them
   * before the data directory goes away.
   * @type {Set<Promise<void>>}
   */
  const activePredictionCycles = new Set();

  /**
   * When the last prediction cycle actually started (ms). Gates the
   * uplink-online edge trigger: a flapping link fires the edge on every
   * recovered probe, and a full cycle per edge flooded the record store
   * (measured in production).
   * @type {number}
   */
  let lastPredictionCycleStartedAt = 0;

  /** @type {Function[]} */
  const unsubscribes = [];

  /** @type {object|null} */
  let pluginConfig = null;

  /** @type {object|null} */
  let polarModel = null;

  /** @type {string|null} */
  let polarLoadedId = null;

  /** @type {object|null} */
  let polarLoadedTable = null;

  /** @type {boolean} */
  let hasPosition = false;

  /** @type {boolean} */
  let hasRunPredictionWithPosition = false;

  /** @type {Function} */
  const setStatus = (app.setPluginStatus || app.setProviderStatus)?.bind(app);

  /** @type {{lastPrediction: object, lastForecastTime: Date|null, sourceInfo: object}|null} */
  const statusCache = null;

  /**
   * Normalizes a deploy state value to "deployed" or "stowed" or null.
   * Handles various Signal K value formats (string, object with .value).
   * @param {unknown} val
   * @returns {string|null}
   */
  function normalizeDeployState(val) {
    if (val == null) return null;
    if (typeof val === "object" && typeof val.value === "string")
      val = val.value;
    if (typeof val === "string") {
      const lower = val.toLowerCase();
      if (lower === "deployed" || lower === "deploy") return "deployed";
      if (lower === "stowed" || lower === "stow" || lower === "retracted")
        return "stowed";
    }
    return null;
  }

  /**
   * Gets active solar arrays from configuration.
   *
   * @param {object} config - Plugin configuration
   * @returns {Array<object>}
   */
  function getActiveSolarArrays(config) {
    const arrays = config?.solarArrays || [];
    return arrays.filter((a) => a.enabled !== false);
  }

  /**
   * Gets active mechanical generators from configuration.
   *
   * @param {object} config - Plugin configuration
   * @returns {Array<object>}
   */
  function getActiveGenerators(config) {
    const generators = config?.mechanicalGenerators || [];
    return generators
      .filter((g) => g.enabled !== false)
      .map((g) => ({
        ...g,
        curve: parseManufacturerCurve(g.manufacturerCurve),
      }));
  }

  /**
   * Power paths of the configured renewable generators (wind, hydro).
   *
   * Venus `dcPower` is `shunt + solar` — only solar is added back, so
   * wind, hydro, and alternator charging all drive it negative (see
   * {@link detectEngineCharging}). To read the alternator's signature
   * off the shunt, the measured renewable output must be subtracted
   * first; these are the paths to subtract. Solar is deliberately
   * excluded (already added back by Venus), and so are gensets (their
   * charging is combustion — the signature should fire for them).
   *
   * @param {object} config - Plugin configuration
   * @returns {Array<string>} Power paths of wind/hydro generators
   */
  function renewablePowerPaths(config) {
    return getActiveGenerators(config)
      .filter(
        (g) =>
          (g.type === "wind" || g.type === "hydro") &&
          typeof g.powerPath === "string" &&
          g.powerPath !== "",
      )
      .map((g) => g.powerPath);
  }

  /**
   * Configured engines, with the legacy single-alternator setting
   * (`battery.engineAlternatorWatts`) normalized into a default "main"
   * engine entry when no engines are configured. Engine ids are Signal K
   * propulsion instance names — "main", "port", "starboard", whatever
   * the vessel has.
   *
   * @param {object} config - Plugin configuration
   * @returns {Array<{id: string, name?: string, alternatorWatts: number}>}
   */
  function getActiveEngines(config) {
    // An explicit engines array is authoritative — an empty one means the
    // vessel has no engine tier (or all electric), so the legacy fallback
    // must not resurrect a "main" engine.
    if (Array.isArray(config?.engines)) {
      return config.engines.filter(
        (e) =>
          e && typeof e.id === "string" && e.id !== "" && e.enabled !== false,
      );
    }
    const legacyWatts = config?.battery?.engineAlternatorWatts;
    if (typeof legacyWatts === "number" && legacyWatts > 0) {
      return [
        {
          id: "main",
          name: "Engine",
          alternatorWatts: legacyWatts,
        },
      ];
    }
    return [];
  }

  /**
   * Configured gensets (dedicated generators). Most boats have none —
   * tier 2 is simply empty then.
   *
   * @param {object} config - Plugin configuration
   * @returns {Array<{id: string, name?: string, outputWatts: number}>}
   */
  function getActiveGensets(config) {
    return (config?.gensets || []).filter(
      (g) =>
        g &&
        typeof g.id === "string" &&
        g.id !== "" &&
        typeof g.outputWatts === "number" &&
        g.outputWatts > 0 &&
        g.enabled !== false,
    );
  }

  /**
   * Gets efficiency from the appropriate learning matrix.
   *
   * @param {string} arrayId - Array identifier
   * @param {boolean} isSailing - Whether vessel is sailing
   * @param {number} azimuth - Sun azimuth in radians
   * @param {number} elevation - Sun elevation in radians
   * @param {number|null} awa - Apparent wind angle in radians (sailing only)
   * @returns {number} Efficiency [0, 1]
   */
  function getEfficiency(arrayId, isSailing, azimuth, elevation, awa) {
    const matrix = solarMatrices.get(arrayId);

    if (!matrix) {
      const learning = pluginConfig?.learning || DEFAULT_CONFIG.learning;
      return learning.defaultEfficiency || 0.7;
    }

    if (isSailing && awa != null) {
      return matrix.getSailing(azimuth, elevation, awa);
    }

    return matrix.getAnchored(azimuth, elevation);
  }

  /**
   * Resolves the anemometer height in meters.
   *
   * Preference order: explicit config override, then the Signal K
   * `design.airHeight` path (the standard path for mast height above
   * waterline, where the anemometer typically sits at the masthead), then
   * the built-in default.
   *
   * @returns {number} Anemometer height in meters
   */
  function resolveAnemometerHeight() {
    const cfg = pluginConfig?.windProtection || {};
    if (cfg.anemometerHeightM && cfg.anemometerHeightM > 0) {
      return cfg.anemometerHeightM;
    }
    const airHeight = toNumber(app.getSelfPath("design.airHeight"));
    if (airHeight != null && airHeight > 0) {
      return airHeight;
    }
    return DEFAULT_ANEMOMETER_HEIGHT_M;
  }

  /**
   * Window-averaged power (W) for a tracked power path — the same
   * 5-minute running average the solar learning uses. Deploy-state
   * inference reads this instead of the instantaneous value: a
   * hydrogenerator producing 0↔20 W flicker at its cut-in speed must not
   * flap its detected state between deployed and stowed on every sample
   * (78 flips over one passage in the wild). Null when no history exists
   * (fresh start), so callers fall back to the instantaneous reading.
   *
   * The window's reference time is the newest history sample (like
   * `averagedWindKnots`), so deltas carrying explicit timestamps — including
   * test time-travel and a stalled sensor — are measured against the data's
   * own clock rather than wall-clock now.
   *
   * @param {string} path - Configured power path
   * @returns {number|null} Average watts over the window, or null
   */
  function averagedPowerW(path) {
    const samples = solarPowerHistory.get(path) || [];
    if (samples.length === 0) return null;
    const refTime = Math.max(...samples.map((s) => s.time));
    const recent = samples.filter(
      (s) => s.time >= refTime - DEFAULT_POWER_AVERAGE_WINDOW_MS,
    );
    if (recent.length === 0) return null;
    return recent.reduce((sum, s) => sum + s.value, 0) / recent.length;
  }

  /**
   * Window-averaged wind speed (knots) across all tracked wind paths — the
   * sustained-wind basis for wind generator deploy/stow verdicts, so a
   * single gust or lull cannot push the reading across a threshold on one
   * sample. The current instantaneous reading is included as the newest
   * sample. The window's reference time is the newest history sample, so
   * tests can "time travel" via delta timestamps.
   *
   * @param {number|null} currentWindKnots - Latest instantaneous reading
   * @returns {{avgWindKnots: number|null, recentCount: number}} Average
   *          knots over the window (null when no samples exist) and the
   *          number of history samples it is based on
   */
  function averagedWindKnots(currentWindKnots) {
    const allWindHistory = [
      ...(windHistory.get("environment.wind.speedApparent") || []),
      ...(windHistory.get("environment.wind.speedOverGround") || []),
      ...(windHistory.get("environment.wind.speedTrue") || []),
    ];
    if (allWindHistory.length === 0 && currentWindKnots == null) {
      return { avgWindKnots: null, recentCount: 0 };
    }
    const refTime =
      allWindHistory.length > 0
        ? Math.max(...allWindHistory.map((s) => s.time))
        : Date.now();
    const recentWind = allWindHistory.filter(
      (s) => s.time >= refTime - WIND_HISTORY_MS,
    );
    const samples =
      currentWindKnots != null
        ? [...recentWind, { speed: currentWindKnots }]
        : recentWind;
    const avgWindKnots =
      samples.length > 0
        ? samples.reduce((sum, s) => sum + s.speed, 0) / samples.length
        : null;
    return { avgWindKnots, recentCount: recentWind.length };
  }

  /**
   * Estimates the current sustained boat speed (m/s) as the mean of the
   * recent speed-through-water samples — the basis for hydrogenerator
   * deploy/stow verdicts, so a single surf spike over the stow limit (or
   * a lull below cut-in) cannot flip a recommendation the sustained
   * speed does not justify. Null when no recent samples exist.
   *
   * @returns {number|null} Sustained STW in m/s, or null
   */
  function observedStwMs() {
    const now = Date.now();
    const recent = stwHistory.filter((s) => s.time >= now - STW_HISTORY_MS);
    if (recent.length === 0) return null;
    return recent.reduce((sum, s) => sum + s.speed, 0) / recent.length;
  }

  /**
   * Lookback window for the sustained stow-evidence trail: long enough
   * that a streak spanning `STOW_EVIDENCE_MIN_MS` is fully represented,
   * plus one gap tolerance so a streak just over the minimum survives.
   */
  const STOW_TRAIL_LOOKBACK_MS = STOW_EVIDENCE_MIN_MS + STOW_EVIDENCE_GAP_MS;

  /** Trail granularity: 5-minute buckets, matching the recorded samples
   *  and the history backfill's resolution, so live verdicts and the
   *  recorded timeline weigh the same evidence at the same granularity. */
  const STOW_TRAIL_BUCKET_MS = 5 * 60 * 1000;

  /**
   * Current battery state of charge (0–1) from the configured SoC path,
   * or null when unknown. Shared by the deploy-state inference (the
   * regulation-SoC guard) and the sample recorder.
   *
   * @returns {number|null}
   */
  function currentSoC() {
    const socPath =
      pluginConfig?.battery?.socPath ||
      "electrical.batteries.house.capacity.stateOfCharge";
    let soc = deltaState.get(socPath) || app.getSelfPath(socPath);
    // Handle Signal K object-structured values
    if (soc && typeof soc === "object" && typeof soc.value === "number") {
      soc = soc.value;
    }
    return toNumber(soc);
  }

  /**
   * Sustained stow-evidence trail for a deployable generator, built from
   * the delta-fed histories (the same streams the learning and deploy-state
   * averaging already track): 5-minute epoch-aligned buckets of mean power,
   * mean wind and mean speed-through-water, oldest first. Wind and STW
   * carry forward across buckets where their sensor was silent (mirroring
   * the history backfill's carry-forward); power does not — a zero reading
   * must be actual, so a silent charger never fabricates stow evidence.
   *
   * The caller's current reading is appended as the newest step, timed at
   * the trail's reference instant: the newest history sample when one
   * exists (deltas may carry explicit timestamps — tests time-travel and a
   * stalled sensor must not strand the window in the past), else
   * wall-clock now.
   *
   * @param {object} gen - Generator config (id, powerPath)
   * @param {{powerW: number|null, windKnots: number|null, stwKnots: number|null}} current
   *        The live reading being evaluated
   * @returns {Array<{timeMs: number, powerW: number|null, windKnots: number|null, stwKnots: number|null}>}
   */
  function generatorStowTrail(gen, current) {
    const powerAll =
      gen.powerPath != null ? solarPowerHistory.get(gen.powerPath) || [] : [];
    const windAll = [
      ...(windHistory.get("environment.wind.speedApparent") || []),
      ...(windHistory.get("environment.wind.speedOverGround") || []),
      ...(windHistory.get("environment.wind.speedTrue") || []),
    ];
    const stwAll = stwHistory.map((s) => ({
      time: s.time,
      value: toKnots(s.speed),
    }));
    const newestRaw = Math.max(
      0,
      ...powerAll.map((s) => s.time),
      ...windAll.map((s) => s.time),
      ...stwAll.map((s) => s.time),
    );
    const ref = newestRaw > 0 ? newestRaw : Date.now();
    const windowStart = ref - STOW_TRAIL_LOOKBACK_MS;
    const powerRaw = powerAll.filter(
      (s) => s.time > windowStart && s.time <= ref,
    );
    const windRaw = windAll.filter(
      (s) => s.time > windowStart && s.time <= ref,
    );
    const stwRaw = stwAll.filter((s) => s.time > windowStart && s.time <= ref);

    const bucketIndex = (time) => Math.floor(time / STOW_TRAIL_BUCKET_MS);
    const accum = new Map();
    const add = (time, key, value) => {
      const idx = bucketIndex(time);
      let b = accum.get(idx);
      if (!b) {
        b = {
          powerSum: 0,
          powerCount: 0,
          windSum: 0,
          windCount: 0,
          stwSum: 0,
          stwCount: 0,
        };
        accum.set(idx, b);
      }
      const sumKey = `${key}Sum`;
      const countKey = `${key}Count`;
      b[sumKey] += value;
      b[countKey] += 1;
    };
    for (const s of powerRaw) add(s.time, "power", s.value);
    for (const s of windRaw) add(s.time, "wind", s.speed);
    for (const s of stwRaw) add(s.time, "stw", s.value);

    const indices = [...accum.keys()].sort((a, b) => a - b);
    const trail = [];
    let lastWind = null;
    let lastStw = null;
    for (const idx of indices) {
      const b = accum.get(idx);
      const powerW = b.powerCount > 0 ? b.powerSum / b.powerCount : null;
      if (b.windCount > 0) lastWind = b.windSum / b.windCount;
      if (b.stwCount > 0) lastStw = b.stwSum / b.stwCount;
      trail.push({
        timeMs: idx * STOW_TRAIL_BUCKET_MS,
        powerW,
        windKnots: lastWind,
        stwKnots: lastStw,
      });
    }
    trail.push({
      timeMs: ref,
      powerW: current.powerW ?? null,
      windKnots: current.windKnots ?? lastWind,
      stwKnots: current.stwKnots ?? lastStw,
    });
    return trail;
  }

  /**
   * Estimates the current wind gust as the max of recent wind speed
   * samples across all wind paths (the same recipe the WPF learning and
   * signalk-meshtastic use — no dedicated gust sensor on board).
   *
   * @returns {number|null} Gust estimate in m/s, or null when fewer than
   *          two samples exist in the window
   */
  function currentWindGustMs() {
    const now = Date.now();
    const allWindHistory = [
      ...(windHistory.get("environment.wind.speedApparent") || []),
      ...(windHistory.get("environment.wind.speedOverGround") || []),
      ...(windHistory.get("environment.wind.speedTrue") || []),
    ].filter((s) => s.time >= now - WIND_HISTORY_MS);
    if (allWindHistory.length < 2) return null;
    // Samples are stored in knots; the delta is m/s.
    return Math.max(...allWindHistory.map((s) => s.speed)) * KN_TO_MS;
  }

  /**
   * Current measured wind as a nowcast basis for the wind-protection
   * deltas when the active forecast tier carries no wind (tiers 3/4:
   * logbook observations, clear sky).
   *
   * Speed prefers true wind, then over-ground, then apparent (the same
   * chain the WPF learning uses); gust reuses currentWindGustMs() (recent
   * max — no dedicated gust sensor on board); direction is true wind
   * direction, converted to the degrees the WPF sector lookup expects.
   *
   * @returns {{speedMs: number|null, gustMs: number|null, directionDeg: number|null}}
   *          Values in m/s / degrees, or null when not measurable
   */
  function liveWindNow() {
    const speedMs =
      toNumber(
        deltaState.get("environment.wind.speedTrue") ||
          app.getSelfPath("environment.wind.speedTrue"),
      ) ??
      toNumber(
        deltaState.get("environment.wind.speedOverGround") ||
          app.getSelfPath("environment.wind.speedOverGround"),
      ) ??
      toNumber(
        deltaState.get("environment.wind.speedApparent") ||
          app.getSelfPath("environment.wind.speedApparent"),
      );
    const dirRad = toNumber(
      deltaState.get("environment.wind.directionTrue") ||
        app.getSelfPath("environment.wind.directionTrue"),
    );
    return {
      speedMs,
      gustMs: currentWindGustMs(),
      directionDeg: dirRad != null ? (dirRad * 180) / Math.PI : null,
    };
  }

  /**
   * Resolves the full Wind Protection Factor context for the vessel's
   * current place and a forecast wind direction.
   *
   * Shared by getWindProtection (which needs only the corrected wind/gusts)
   * and publishWindProtection (which also needs the place/sector/factors for
   * the Signal K paths).
   *
   * @param {number} forecastSpeedMs - Forecast wind speed in m/s
   * @param {number|null} forecastGustMs - Forecast gust in m/s
   * @param {number} windDirectionDeg - Forecast wind direction in degrees
   *   (where the wind comes FROM)
   * @param {number} sunElevationRad - Sun elevation in radians (day/night)
   * @returns {{applies: boolean, placeKey: string|null, sector: number,
   *           night: boolean, speedFactor: number, gustFactor: number,
   *           correctedSpeed: number, correctedGust: number|null}|
   *          {applies: false}}
   */
  function resolveWindProtectionContext(
    forecastSpeedMs,
    forecastGustMs,
    windDirectionDeg,
    sunElevationRad,
  ) {
    const disabled = {
      applies: false,
      placeKey: null,
      sector: -1,
      night: false,
      speedFactor: DEFAULT_FACTOR,
      gustFactor: DEFAULT_FACTOR,
      speedSource: SOURCE_NONE,
      gustSource: SOURCE_NONE,
      correctedSpeed: forecastSpeedMs,
      correctedGust: forecastGustMs,
    };
    if (!windProtection) return disabled;

    const pos = unwrapPosition(
      deltaState.get("navigation.position") ||
        app.getSelfPath("navigation.position"),
    );
    if (!pos || pos.latitude == null || pos.longitude == null) return disabled;

    const navStateRaw =
      deltaState.get("navigation.state") || app.getSelfPath("navigation.state");
    const navState =
      navStateRaw && typeof navStateRaw === "object"
        ? navStateRaw.value
        : navStateRaw;
    if (
      navState === "sailing" ||
      navState === "motoring" ||
      navState === "under way"
    ) {
      return disabled;
    }

    const cfg = pluginConfig?.windProtection || {};
    const cellSizeM = cfg.cellSizeM ?? 500;
    const deviceHeightM = cfg.deviceHeightM ?? DEFAULT_DEVICE_HEIGHT_M;
    const z0 = cfg.roughnessLength ?? DEFAULT_ROUGHNESS_LENGTH;

    const key =
      wpfState.placeKey ??
      windProtection.resolvePlace(pos.latitude, pos.longitude, cellSizeM);
    const sector = sectorFromDeg(windDirectionDeg);
    const night = wpfIsNight(sunElevationRad);

    // Resolve with the sector fallback: an unlearned bin borrows from a
    // *learned* neighbor (never from a neighbor that is itself a fallback)
    // so a wind shift into an unsampled sector keeps the shelter the user
    // already has, instead of dropping to 1.0 for the whole tail of the
    // forecast. Each factor is resolved independently and scaled only when
    // its source is not "none".
    const {
      speed: speedFactor,
      gust: gustFactor,
      speedSource,
      gustSource,
    } = windProtection.getFactorsWithFallback(key, sector, night, {
      crossBinGustFallback: cfg.crossBinGustFallback === true,
    });

    // No correction of any kind for this place/sector → pass through.
    if (speedSource === SOURCE_NONE && gustSource === SOURCE_NONE) {
      return {
        applies: false,
        placeKey: key,
        sector,
        night,
        speedFactor,
        gustFactor,
        speedSource,
        gustSource,
        correctedSpeed: forecastSpeedMs,
        correctedGust: forecastGustMs,
      };
    }

    // Scale at the 10 m reference, then translate down to device height.
    // A factor whose source is "none" stays at 1.0 so it doesn't move the
    // forecast; the other factor (learned or fallback) still applies.
    const speedScale =
      speedSource === SOURCE_NONE ? DEFAULT_FACTOR : speedFactor;
    const gustScale = gustSource === SOURCE_NONE ? DEFAULT_FACTOR : gustFactor;
    const correctedSpeed10m = forecastSpeedMs * speedScale;
    const correctedGust10m =
      forecastGustMs != null ? forecastGustMs * gustScale : null;

    const correctedSpeed = toDeviceHeight(correctedSpeed10m, deviceHeightM, z0);
    const correctedGust =
      correctedGust10m != null
        ? toDeviceHeight(correctedGust10m, deviceHeightM, z0)
        : null;

    // A gust is, by definition, a wind speed peak above the mean — the
    // forecasted gust can never be smaller than the forecasted base wind.
    // The factors can push the corrected gust below the corrected speed
    // (e.g. a small gust factor with a large speed factor, or just forecast
    // rounding), so floor the corrected gust at the corrected speed.
    const flooredGust =
      correctedGust != null ? Math.max(correctedGust, correctedSpeed) : null;

    return {
      applies: true,
      placeKey: key,
      sector,
      night,
      speedFactor,
      gustFactor,
      speedSource,
      gustSource,
      correctedSpeed,
      correctedGust: flooredGust,
    };
  }

  /**
   * Gets wind protection correction for the current place.
   *
   * Returns null when WPF is disabled, the boat is under way, there is no
   * position, or no factor (learned or sector fallback) exists for this
   * place/sector — in all those cases the prediction engine applies no
   * correction (factor 1.0).
   *
   * @param {number} forecastSpeedMs - Forecast wind speed in m/s
   * @param {number|null} forecastGustMs - Forecast gust in m/s
   * @param {number} windDirectionDeg - Forecast wind direction in degrees
   *   (where the wind comes FROM)
   * @param {number} sunElevationRad - Sun elevation in radians (day/night)
   * @returns {{speed: number, gust: number}|null} corrected wind/gusts at
   *   the device height, in m/s; null means "no correction"
   */
  function getWindProtection(
    forecastSpeedMs,
    forecastGustMs,
    windDirectionDeg,
    sunElevationRad,
  ) {
    const ctx = resolveWindProtectionContext(
      forecastSpeedMs,
      forecastGustMs,
      windDirectionDeg,
      sunElevationRad,
    );
    if (!ctx.applies) return null;
    return { speed: ctx.correctedSpeed, gust: ctx.correctedGust };
  }

  /**
   * Publishes the current Wind Protection Factor at Signal K paths under
   * `electrical.energy.prediction.windProtection.*` so other consumers and
   * the instrument panel can see the learned correction for this place.
   *
   * The factor/place fields are only meaningful at rest with a resolved
   * place; under way or with no learned factor they are cleared (null) so
   * stale anchorage numbers don't linger.
   *
   * `correctedSpeed`/`correctedGust` publish the **effective wind now**:
   * the current forecast hour's wind when the active tier carries one,
   * otherwise the current measured wind as a nowcast (tiers 3/4 carry no
   * wind at all), in both cases adjusted by the WPF (learned factor at a
   * protected anchorage, identity under way / at sea). `forecastSpeed`/
   * `forecastGust` stay forecast-only — null when the tier has no wind —
   * so consumers can tell a real forecast from a measured nowcast.
   *
   * `speedProtection`/`gustProtection` are the human-facing percentages:
   * how much of the wind the anchorage takes out, (1 − factor) × 100.
   * The factor is a multiplier and reads inverted as a percentage
   * (factor 1.0 — measured equals forecast, NO protection — renders as
   * "100%"), so panels should prefer these: measured == forecast → 0,
   * sheltered to 40% of forecast → 60. The evidence policy bounds them:
   * an unproven strong claim holds at 50 and the learnable-ratio floor
   * caps them at 90.
   *
   * @returns {void}
   */
  function publishWindProtection() {
    if (!advisoryPublisher) return;
    const base = "electrical.energy.prediction.windProtection";

    // Resolve the current forecast point (nearest now) for direction + sun.
    // Reads the RAW (pre-WPF) forecast: lastForecast already carries the
    // wind-protection correction, and resolveWindProtectionContext applies
    // it again — using the corrected store here would double-apply the
    // factor + height translation.
    const forecast = predictionEngine?.lastRawForecast || [];
    const now = new Date();
    const current = forecast.find(
      (p) => Math.abs(p.time.getTime() - now.getTime()) < 1800000,
    );
    const pos = unwrapPosition(
      deltaState.get("navigation.position") ||
        app.getSelfPath("navigation.position"),
    );

    const updates = {
      [`${base}.enabled`]: windProtection ? true : false,
      [`${base}.placeKey`]: null,
      [`${base}.sector`]: null,
      [`${base}.night`]: null,
      [`${base}.speedFactor`]: null,
      [`${base}.gustFactor`]: null,
      [`${base}.speedFactorSource`]: null,
      [`${base}.gustFactorSource`]: null,
      [`${base}.speedProtection`]: null,
      [`${base}.gustProtection`]: null,
      [`${base}.forecastSpeed`]: null,
      [`${base}.forecastGust`]: null,
      [`${base}.correctedSpeed`]: null,
      [`${base}.correctedGust`]: null,
      [`${base}.position`]: pos || null,
    };

    if (current && pos) {
      const { sunPosition } = require("./solar.js");
      const sunPos = sunPosition(now, pos.latitude, pos.longitude);
      // Wind basis for the corrected paths: the current forecast hour's
      // wind when the active tier carries one; otherwise the current
      // MEASURED wind as a nowcast. Tiers 3/4 (logbook observations, clear sky)
      // carry no wind, which used to leave correctedSpeed/correctedGust
      // null — the instrument panel lost wind entirely on forecast-
      // degraded days. The measured basis flows through the same WPF
      // correction a forecast would (identity when none applies).
      const live = liveWindNow();
      const basisSpeed = current.windSpeedMs ?? live.speedMs;
      const basisGust = current.gustSpeedMs ?? live.gustMs;
      const basisDir = current.windDirectionDeg ?? live.directionDeg;

      if (basisSpeed != null) {
        // The engine's corrected forecast is in m/s; publish m/s deltas.
        const ctx = resolveWindProtectionContext(
          basisSpeed,
          basisGust,
          basisDir ?? 0,
          sunPos.altitude,
        );
        if (ctx.placeKey != null) {
          updates[`${base}.placeKey`] = ctx.placeKey;
          updates[`${base}.sector`] = ctx.sector >= 0 ? ctx.sector : null;
          updates[`${base}.night`] = ctx.night;
          updates[`${base}.speedFactor`] = ctx.speedFactor;
          updates[`${base}.gustFactor`] = ctx.gustFactor;
          updates[`${base}.speedFactorSource`] = ctx.speedSource;
          updates[`${base}.gustFactorSource`] = ctx.gustSource;
          updates[`${base}.forecastSpeed`] = current.windSpeedMs ?? null;
          updates[`${base}.forecastGust`] = current.gustSpeedMs ?? null;
          // Human-facing protection percentages: how much of the wind the
          // anchorage takes out, derived from the (evidence-gated) factor.
          // The factor itself is a multiplier and reads inverted when
          // rendered as a percentage (factor 1.0 — measured equals
          // forecast, i.e. NO protection — displays as "100%"), which is
          // exactly how a self-comparison-poisoned bin showed "WPF 100%"
          // at an anchorage with real wind. These paths say it directly:
          // measured == forecast → 0; sheltered to 40% of forecast → 60.
          // Bounded by the evidence policy: an unproven strong claim is
          // held at 50, and the floor on learnable ratios caps this at 90.
          const protectionFromFactor = (f) =>
            f == null ? null : Math.round((1 - f) * 1000) / 10;
          updates[`${base}.speedProtection`] = protectionFromFactor(
            ctx.speedFactor,
          );
          updates[`${base}.gustProtection`] = protectionFromFactor(
            ctx.gustFactor,
          );
        }
        // The corrected values are meaningful even without a learned
        // factor (identity passthrough at sea) and even without a forecast
        // at all (measured nowcast): the consumer always sees an effective
        // wind. Floor the gust at the speed — a gust is by definition a
        // peak above the mean (resolveWindProtectionContext floors only
        // its correction path, not the disabled passthrough).
        updates[`${base}.correctedSpeed`] = ctx.correctedSpeed;
        updates[`${base}.correctedGust`] =
          ctx.correctedGust != null
            ? Math.max(ctx.correctedGust, ctx.correctedSpeed)
            : null;
      }
    }

    advisoryPublisher.publishDelta(updates);
  }

  /**
   * Creates or updates solar matrices for configured arrays.
   *
   * @param {object} config - Plugin configuration
   * @returns {Promise<void>}
   */
  async function initializeMatrices(config) {
    const arrays = getActiveSolarArrays(config);
    const dataDir = app.getDataDirPath();

    // Load existing matrices. Failures here (e.g. storage errors) must not
    // propagate: a throw during start() takes down the whole Signal K server
    // process and turns one bad file into a boot crash loop.
    let existing = [];
    try {
      existing = await deps.loadMatrices(dataDir);
    } catch (error) {
      app.error(
        `Failed to load saved solar matrices, starting fresh: ${error.message}`,
      );
    }

    // Create matrix instances
    for (const array of arrays) {
      const id = array.id;

      // Check if already loaded
      if (solarMatrices.has(id)) {
        continue;
      }

      // Try to load from saved data
      const saved = existing.find((m) => m.arrayId === id);
      if (saved) {
        solarMatrices.set(id, deps.SolarMatrix.fromJSON(saved));
        app.debug(`Loaded solar matrix for ${id}`);
      } else {
        solarMatrices.set(id, new deps.SolarMatrix(id));
        app.debug(`Created new solar matrix for ${id}`);
      }
    }
  }

  /**
   * Initializes the load profile from disk.
   *
   * @returns {Promise<void>}
   */
  async function initializeLoadProfile() {
    const dataDir = app.getDataDirPath();

    try {
      if (predictionEngine?.loadProfile) {
        const loaded = await deps.loadLoadProfile(
          dataDir,
          predictionEngine.loadProfile,
        );
        if (loaded) {
          app.debug(`Loaded load profile from disk`);
        } else {
          app.debug(`No load profile found on disk, starting fresh`);
        }
      }
    } catch (error) {
      app.error(`Failed to load load profile: ${error.message}`);
    }
  }

  /**
   * Initializes the wind protection factor store from disk.
   *
   * @param {object} config - Plugin configuration
   * @returns {Promise<void>}
   */
  async function initializeWindProtection(config) {
    const wpfConfig = config.windProtection || {};
    if (wpfConfig.enabled === false) {
      windProtection = null;
      app.debug("Wind Protection Factor disabled in config");
      return;
    }

    const dataDir = app.getDataDirPath();
    try {
      const saved = await deps.loadWindProtection(dataDir);
      if (saved) {
        windProtection = deps.WindProtectionStore.fromJSON(saved);
        app.debug(
          `Loaded wind protection store: ${windProtection.sizePlaces} places, ${windProtection.sizeSpeed} speed bins, ${windProtection.sizeGust} gust bins`,
        );
      } else {
        windProtection = new deps.WindProtectionStore({
          alpha: wpfConfig.emaAlpha,
          maxPlaces: wpfConfig.maxPlaces,
          learnGusts: wpfConfig.learnGusts !== false,
          minForecastWindKnots: wpfConfig.minForecastWindKnots,
        });
        app.debug(`No wind protection store found, starting fresh`);
      }
    } catch (error) {
      app.error(`Failed to load wind protection store: ${error.message}`);
      windProtection = new deps.WindProtectionStore({
        alpha: wpfConfig.emaAlpha,
        maxPlaces: wpfConfig.maxPlaces,
        learnGusts: wpfConfig.learnGusts !== false,
        minForecastWindKnots: wpfConfig.minForecastWindKnots,
      });
    }
  }

  /**
   * Loads the last recorded per-device deploy states (carry-forward
   * fallback for the live detection).
   *
   * `runPredictionCycle` rebuilds `currentDeployStates` fresh each cycle
   * from live power + conditions. At night a deployable solar array
   * (FLINsail) naturally produces ~0 W, so neither "power > 0" nor "0 W in
   * daytime" yields a definite state — after a server restart the Map is
   * empty and `detectedState` publishes as `null` even though the array
   * was last known to be, say, "deployed". The 5-minute sample recordings
   * already persist `deployStates` per device, so we recover the last
   * known state per device as a fallback.
   *
   * The most recent sample may lack a device whose state can't be
   * inferred right now (e.g. FLINsail at night), so rather than only reading
   * the single newest sample we walk backwards through the recent samples
   * and take, per device, the most recent definite entry within
   * `SEED_FRESHNESS_MS`. This recovers a device that last produced a
   * definite reading a few hours ago (e.g. the last daytime "deployed"
   * before sunset) without carrying forward indefinitely across a
   * multi-day outage.
   *
   * @returns {Promise<object|null>} `{ deviceId: "deployed"|"stowed" }` or null
   */
  async function getLastDeployStates() {
    if (!recorder) return null;
    try {
      const now = Date.now();
      // Newest-first within the freshness window only. The previous
      // implementation loaded every sample from the last 48 h (~576 records
      // at the 5-min cadence) and JSON-parsed them on every prediction
      // cycle, then discarded everything older than the freshness cutoff;
      // the bounded newest-first read returns the same usable set — at most
      // the samples the freshness window can even contain — without the
      // per-cycle parse work.
      const samples = recorder.latestRecords(
        "sample",
        new Date(now - SEED_FRESHNESS_MS),
        DEPLOY_SEED_MAX_SAMPLES,
      );
      if (samples.length === 0) return null;
      // Walk newest-first; take the most recent definite state per device
      // within the freshness window. A device absent from the newest sample
      // (e.g. FLINsail at night) is recovered from an earlier sample.
      const result = {};
      for (const s of samples) {
        const states = s.deployStates;
        if (!states || typeof states !== "object") continue;
        for (const [id, state] of Object.entries(states)) {
          if (state === "deployed" || state === "stowed") {
            if (result[id] == null) result[id] = state;
          }
        }
      }
      return Object.keys(result).length > 0 ? result : null;
    } catch (error) {
      app.debug(`getLastDeployStates: failed (${error.message})`);
      return null;
    }
  }

  /**
   * Seeds deltaState with the last-known sticky signals (navigation.state,
   * navigation.position) from the most recent sample recording.
   *
   * On a fresh server start, deltaState is empty and signalk-autostate may
   * not have published navigation.state yet, so the first prediction cycle
   * would read "unknown" — producing "vessel nav state unknown" wind-gen
   * recommendations and skipping WPF application. The last recorded sample
   * carries the carried-forward sticky state from before the restart.
   *
   * Only seeds if the server (app.getSelfPath) does not already have a
   * current value, so we never override a live reading.
   *
   * @returns {Promise<void>}
   */
  async function seedStickyStateFromRecordings() {
    if (!recorder) return;
    try {
      const now = Date.now();
      // Look back up to 2 days for the most recent sample — newest-first
      // LIMIT 1 instead of loading and parsing every sample in the window
      const [last] = recorder.latestRecords(
        "sample",
        new Date(now - 2 * 24 * 3600000),
        1,
      );
      if (!last) {
        app.debug("seedStickyState: no recent samples found, skipping seed");
        return;
      }
      // Seed navState only if the server doesn't have it
      if (
        last.navState &&
        last.navState !== "unknown" &&
        !deltaState.has("navigation.state")
      ) {
        const serverNav = app.getSelfPath("navigation.state");
        const serverNavVal =
          serverNav && typeof serverNav === "object"
            ? serverNav.value
            : serverNav;
        if (!serverNavVal) {
          deltaState.set("navigation.state", last.navState);
          app.debug(
            `seedStickyState: seeded navigation.state = ${last.navState} from sample at ${last.timestamp}`,
          );
        }
      }
      // Seed position only if the server doesn't have it
      if (
        last.position &&
        last.position.latitude != null &&
        !deltaState.has("navigation.position")
      ) {
        const serverPos = app.getSelfPath("navigation.position");
        const serverPosVal =
          serverPos && typeof serverPos === "object"
            ? (serverPos.value ?? serverPos)
            : serverPos;
        if (!serverPosVal) {
          deltaState.set("navigation.position", last.position);
          app.debug(
            `seedStickyState: seeded navigation.position from sample at ${last.timestamp}`,
          );
        }
      }
    } catch (error) {
      app.debug(`seedStickyState: failed (${error.message})`);
    }
  }

  /**
   * Builds and updates the plugin status line.
   *
   * @returns {void}
   */
  function updateStatus() {
    if (!setStatus) {
      return;
    }

    try {
      let currentSoC = app.getSelfPath(
        pluginConfig?.battery?.socPath ||
          "electrical.batteries.house.capacity.stateOfCharge",
      );
      // Handle Signal K object-structured values
      if (
        currentSoC &&
        typeof currentSoC === "object" &&
        typeof currentSoC.value === "number"
      ) {
        currentSoC = currentSoC.value;
      }
      const socPercent =
        currentSoC != null && !isNaN(currentSoC)
          ? Math.round(currentSoC * 100)
          : null;

      const sourceInfo = ingestionFSM?.getSourceInfo();
      const timeToFull = predictionEngine?.getTimeToFull();
      const timeToEmpty = predictionEngine?.getTimeToEmpty();

      let status = "Ready.";

      // Add SoC and time predictions
      if (socPercent != null) {
        status += ` SoC: ${socPercent}%`;

        if (timeToFull) {
          const hoursToFull = Math.ceil(
            (timeToFull.getTime() - Date.now()) / 3600000,
          );
          status += ` → full (${hoursToFull}h)`;
        } else if (timeToEmpty) {
          const hoursToEmpty = Math.ceil(
            (timeToEmpty.getTime() - Date.now()) / 3600000,
          );
          status += ` ↓ empty (${hoursToEmpty}h)`;
        }
      }

      // Add current generation (current hour from forecast)
      if (predictionEngine?.lastPrediction?.length > 0) {
        const current = predictionEngine.lastPrediction[0];
        const solarGen = Math.round(current.idealSolarYieldWh);
        const windGen = Math.round(current.idealWindYieldWh);
        const totalGen = solarGen + windGen;
        if (totalGen > 0) {
          const genParts = [];
          if (solarGen > 0) genParts.push(`${solarGen}W solar`);
          if (windGen > 0) genParts.push(`${windGen}W wind/hydro`);
          status += ` Generating: ${genParts.join(", ")}`;
        }

        // Add forecast horizon summary
        const totalYield = predictionEngine.lastPrediction.reduce(
          (sum, p) => sum + p.idealSolarYieldWh + p.idealWindYieldWh,
          0,
        );
        status += ` ${predictionEngine.predictionHours}h: ${formatWh(totalYield)}`;
      }

      // Add weather source
      if (sourceInfo?.available) {
        status += ` Weather: ${sourceInfo.source}`;
      }

      // Add matrix info
      const matrixCount = solarMatrices.size;
      if (matrixCount > 0) {
        let totalBins = 0;
        for (const matrix of solarMatrices.values()) {
          totalBins += matrix.anchored.size + matrix.sailing.size;
        }
        status += ` Learning: ${matrixCount} array${matrixCount > 1 ? "s" : ""}, ${totalBins} bins`;
      }

      // Add load-profile learned bins so the flat-fallback vs learned-bin
      // state is visible (predicted house load is flat until bins pass the
      // min-days gate)
      const learnedBins = predictionEngine?.loadProfile?.learnedBins?.() ?? [];
      if (learnedBins.length > 0) {
        status += ` Load: ${learnedBins.length} bins`;
      }

      // Add active advisories count
      const activeNotifications =
        advisoryPublisher?.getActiveNotifications?.() ?? new Map();
      const activeCount = Array.from(activeNotifications.values()).filter(
        (n) => n.state !== "normal",
      ).length;
      if (activeCount > 0) {
        status += ` [${activeCount} active]`;
      }

      setStatus(status);
    } catch (error) {
      app.error(`Failed to update status: ${error.message}`);
    }
  }

  /**
   * Refreshes the polar speed model from the active polar resource.
   *
   * Reads the `polars.activePolar` pointer (published by polar tools
   * like signalk-polar-management), fetches the referenced polar table
   * in-process via the resource provider API, and keeps it cached until
   * the pointer changes. With no polar selected or no provider
   * installed, the model is null and the prediction engine keeps its
   * observed-speed behavior — polars are strictly optional and need no
   * configuration: if a polar is there, we use it.
   *
   * @returns {Promise<void>}
   */
  async function refreshPolarModel() {
    const readValue = (p) => deltaState.get(p) ?? app.getSelfPath(p);
    const { model, id, table } = await loadActivePolarModel({
      app,
      readValue,
      cachedId: polarLoadedId,
      cachedTable: polarLoadedTable,
    });
    if (model !== polarModel || id !== polarLoadedId) {
      if (model) {
        app.debug(
          `Active polar '${id}' loaded (performanceFactor ${model.performanceFactor})`,
        );
      } else if (polarModel) {
        app.debug("Active polar no longer available");
      }
    }
    polarModel = model;
    polarLoadedId = id;
    polarLoadedTable = table;
  }

  /**
   * Reads the vessel's onboard timezone offset (ship's time) as minutes
   * east of UTC from the `environment.time.timezoneOffset` path published
   * by @meri-imperiumi/signalk-ships-time (in `(-)hhmm` encoding, e.g.
   * `200` = +02:00, `-930` = -09:30). Prefers the live delta stream and
   * falls back to the server's self path. Returns null when the ships-time
   * plugin is absent or has not published yet — callers then fall back to
   * the host timezone for human-facing times.
   *
   * @returns {number|null} Offset in minutes, or null when unpublished
   */
  function shipsTimeOffsetMinutes() {
    const raw =
      deltaState.get("environment.time.timezoneOffset") ??
      app.getSelfPath("environment.time.timezoneOffset");
    const value = raw && typeof raw === "object" ? raw.value : raw;
    return offsetMinutesFromHhmm(value);
  }

  /**
   * Schedules a background prediction cycle (interval tick, initial delay,
   * GPS/uplink edge triggers) and tracks it so `stop()` can wait for
   * in-flight cycles. Without tracking, a cycle still inside its forecast
   * fetch could write weather-cache files after shutdown, racing callers
   * that remove the data directory (ENOTEMPTY on Windows).
   *
   * @param {string} label - Context for error logging
   * @returns {void}
   */
  function schedulePredictionCycle(label) {
    const run = runPredictionCycle().catch((error) => {
      app.error(`${label} error: ${error.message}`);
    });
    activePredictionCycles.add(run);
    run.then(() => activePredictionCycles.delete(run));
  }

  /**
   * Runs the prediction cycle.
   *
   * @returns {Promise<void>}
   */
  async function runPredictionCycle() {
    if (pluginStopped) {
      app.debug("Prediction cycle skipped: plugin stopped");
      return;
    }
    if (!ingestionFSM || !predictionEngine || !advisoryPublisher) {
      app.debug(
        `Prediction cycle skipped: components not ready (ingestionFSM: ${!!ingestionFSM}, predictionEngine: ${!!predictionEngine}, advisoryPublisher: ${!!advisoryPublisher})`,
      );
      return;
    }

    // Skip if we don't have a valid GPS position yet
    if (
      ingestionFSM.position.latitude == null ||
      ingestionFSM.position.longitude == null
    ) {
      app.debug("Prediction cycle skipped: no GPS position yet");
      return;
    }

    app.debug("Starting prediction cycle...");
    // Stamp before the (possibly slow) forecast fetch: rapid uplink flaps
    // must see a fresh cycle stamp even while this one is in flight
    lastPredictionCycleStartedAt = Date.now();

    try {
      // Get weather forecast
      app.debug("Fetching weather forecast...");
      const forecast = await ingestionFSM.getForecast();
      if (pluginStopped) {
        app.debug("Prediction cycle aborted: plugin stopped mid-cycle");
        return;
      }
      app.debug(
        `Got forecast with ${forecast.length} points, source: ${ingestionFSM.getSourceInfo().source}`,
      );

      // Bad-cycle protection (defense in depth): a degenerate forecast —
      // hours but no weather signal at all — must never overwrite a good
      // cycle. Ingestion already rejects such forecasts at every entry
      // point (tier parse, tier loop, cache restore), so reaching here
      // means an unexpected path: skip the whole cycle, keep the engine's
      // last good prediction (and with it every published delta and the
      // wind-protection values), and retry on the next cycle.
      if (isDegenerateForecast(forecast)) {
        app.error(
          `Degenerate forecast from ${ingestionFSM.getSourceInfo().source} (${forecast.length} all-zero hours) — keeping last good prediction cycle`,
        );
        return;
      }

      // navigation.state drives WPF application (only at rest) and deploy
      // recommendations (can't deploy while under way or when state is
      // unknown). signalk-autostate derives it from GPS movement shortly
      // after position arrives; until it's known, skip the prediction
      // output but keep the forecast cached (the learning cycle's GHI
      // lookup depends on it).
      const navState = predictionEngine
        ? predictionEngine.getNavState()
        : "unknown";
      if (navState === "unknown") {
        app.debug(
          "Prediction output skipped: navigation.state unknown yet (forecast cached)",
        );
        return;
      }
      const underway =
        navState === "sailing" ||
        navState === "motoring" ||
        navState === "under way";

      // Recover the last known deploy states from the most recent sample
      // recording as a carry-forward fallback. At night a deployable solar
      // array produces ~0 W, so the live inference below yields null and a
      // fresh-restart Map would publish `detectedState: null` even though
      // the array was last known to be deployed/stowed. The seeded entries
      // are only a fallback: every definite live inference below overwrites
      // them, and entries the live inference leaves null keep the seed.
      const seededDeployStates = await getLastDeployStates();
      const seededDeployStateIds = new Set();
      const currentDeployStates = new Map();
      if (seededDeployStates) {
        for (const [id, state] of Object.entries(seededDeployStates)) {
          if (state === "deployed" || state === "stowed") {
            currentDeployStates.set(id, state);
            seededDeployStateIds.add(id);
          }
        }
      }
      // Sun elevation gate for the solar 0 W → stowed inference, shared
      // with the recording and backfill paths (below ~5° a deployed panel
      // naturally produces ~0 W, so 0 W alone is not evidence of stowing —
      // including the first minutes after sunrise).
      let sunUp = false;
      const livePos = unwrapPosition(
        deltaState.get("navigation.position") ||
          app.getSelfPath("navigation.position"),
      );
      if (livePos && livePos.latitude != null) {
        sunUp =
          sunPosition(new Date(), livePos.latitude, livePos.longitude ?? 0)
            .altitude > STOW_INFERENCE_MIN_SUN_ALT_RAD;
      }
      for (const array of getActiveSolarArrays(pluginConfig)) {
        // For deployable solar arrays, infer via the shared detector.
        // Power evidence is window-averaged (the same 5-minute average
        // the generators use): on an overcast morning an array's output
        // hovers around zero, and the instantaneous reading flaps the
        // detected state between deployed and stowed on every sample.
        // The detector's dead band holds the previous state for
        // sub-threshold positive output.
        if (array.type === "deployable") {
          const powerVal =
            array.powerPath != null
              ? (averagedPowerW(array.powerPath) ??
                toNumber(deltaState.get(array.powerPath)))
              : null;
          const state = detectSolarArrayState(array, {
            powerW: powerVal,
            deployStateRaw:
              array.deployStatePath != null
                ? deltaState.get(array.deployStatePath) ||
                  app.getSelfPath(array.deployStatePath)
                : null,
            sunUp,
            underway,
            previousState: currentDeployStates.get(array.id) ?? null,
          });
          if (state != null) {
            currentDeployStates.set(array.id, state);
            seededDeployStateIds.delete(array.id);
          }
        }
      }
      for (const gen of getActiveGenerators(pluginConfig)) {
        if (gen.deployStatePath) {
          const val = deltaState.get(gen.deployStatePath);
          const sensorState = normalizeDeployState(val);
          if (sensorState != null) {
            currentDeployStates.set(gen.id, sensorState);
            seededDeployStateIds.delete(gen.id);
          }
        }
        // For deployable generators, infer via the shared detector — the
        // same one the sample recorder and both backfill passes use. Power
        // evidence is the window-averaged output when history exists (a
        // 0↔20 W flicker at cut-in must not flip the detected state every
        // sample), the instantaneous reading otherwise. Stowage evidence
        // is the sustained trail (consecutive recorded samples of 0 W with
        // conditions above the confirm threshold), not a single window.
        if (gen.deployable) {
          const powerVal =
            gen.powerPath != null
              ? (averagedPowerW(gen.powerPath) ??
                toNumber(deltaState.get(gen.powerPath)))
              : null;
          const currentWind = toKnots(
            deltaState.get("environment.wind.speedApparent") ||
              deltaState.get("environment.wind.speedOverGround") ||
              deltaState.get("environment.wind.speedTrue") ||
              app.getSelfPath("environment.wind.speedApparent") ||
              app.getSelfPath("environment.wind.speedOverGround") ||
              app.getSelfPath("environment.wind.speedTrue"),
          );
          const { avgWindKnots: avgWind } = averagedWindKnots(currentWind);
          const sustainedMs = observedStwMs();
          const stwKnots =
            sustainedMs != null
              ? toKnots(sustainedMs)
              : toKnots(deltaState.get("navigation.speedThroughWater"));
          const trail = generatorStowTrail(gen, {
            powerW: powerVal,
            windKnots: avgWind,
            stwKnots,
          });
          const stowEvidence = sustainedStowEvidenceMs(
            gen,
            trail,
            currentSoC(),
          );
          app.debug(
            `Deployable gen ${gen.id} (${gen.type}): avgWind=${avgWind?.toFixed(1) ?? "null"}kn, stw=${stwKnots?.toFixed(1) ?? "null"}kn, powerVal=${powerVal}, stowEvidenceMs=${stowEvidence ?? "null"}`,
          );
          const state = detectGeneratorState(gen, {
            powerW: powerVal,
            windKnots: avgWind,
            stwKnots,
            navState,
            underway,
            previousState: currentDeployStates.get(gen.id) ?? null,
            stowEvidenceMs: stowEvidence,
          });
          if (state != null) {
            currentDeployStates.set(gen.id, state);
            seededDeployStateIds.delete(gen.id);
          }
        }
      }

      // Refresh the optional polar speed model before the engine runs
      // so every consumer (hourly hydro yield, actions, timing) sees the
      // same table this cycle.
      await refreshPolarModel();

      // Run prediction engine (with detected deploy states for the detected track)
      const hourly = predictionEngine.runPrediction(
        forecast,
        currentDeployStates,
      );
      app.debug(`Prediction complete: ${hourly.length} hours forecasted`);

      // Calculate advisories
      const timeToFull = predictionEngine.getTimeToFull();
      const timeToEmpty = predictionEngine.getTimeToEmpty();
      const stowageOpportunity =
        predictionEngine.findStowageOpportunity(currentDeployStates);

      // Combustion sources (#11): gensets + engine(s) as deployable
      // generators with tiered reluctance. Evolves the old
      // engine-run-time calculation — run window, sustained-violation
      // gating, batching and cooldown all come from the tier evaluation.
      const combustionRecommendations =
        predictionEngine.getCombustionRecommendations();

      // Find a surplus-energy opportunity (battery forecast full while
      // yield continues — watermaker/ice-maker case; motoring side-effect).
      // Day/night gated: under way alerts any hour (watchkeeper on duty),
      // at rest only during daytime.
      const surplusConfig = pluginConfig.surplus || {};
      const surplusOpportunity =
        surplusConfig.enabled === false
          ? null
          : predictionEngine.findSurplusOpportunity({
              fullThreshold: surplusConfig.fullThreshold,
              minSurplusWh: surplusConfig.minSurplusWh,
              maxLeadHours: surplusConfig.maxLeadHours,
            });

      // Track the latest surplus window for the consumption-learning gate
      // (LoadProfile's isSurplusActive detector): ticks inside the window
      // are elective-load time, not baseline draw. null clears it.
      lastSurplusWindow = surplusOpportunity;

      // Get unified deployment recommendations for all deployable systems
      const deploymentRecommendations =
        predictionEngine.getDeploymentRecommendations(currentDeployStates);

      // Day/night and navigation-state context for urgency-aware
      // notifications. At night, deployables use visual-only and at-rest
      // non-urgent activity suggestions are held for the morning.
      let isNight = false;
      const posForNight = unwrapPosition(
        deltaState.get("navigation.position") ||
          app.getSelfPath("navigation.position"),
      );
      if (posForNight && posForNight.latitude != null) {
        const sunPos = sunPosition(
          new Date(),
          posForNight.latitude,
          posForNight.longitude ?? 0,
        );
        isNight = wpfIsNight(sunPos.altitude);
      }

      // Per-device state confidence for urgency. A positive power reading
      // or a sensor-provided state is HIGH confidence; an inferred stowed
      // state is MEDIUM; a state recovered from the last recording as a
      // carry-forward fallback (live inference yielded null, e.g. at night)
      // is LOW; a genuinely-unknown state with no history is NONE (worst
      // case — assume deployed).
      const deployConfidences = new Map();
      for (const rec of deploymentRecommendations) {
        const state = currentDeployStates.get(rec.id) ?? null;
        if (seededDeployStateIds.has(rec.id)) {
          // Carried forward from the last recording: stale but not unknown.
          deployConfidences.set(rec.id, StateConfidence.LOW);
        } else if (state === "deployed") {
          // Deployed inference is only set from positive power / sensor —
          // both are HIGH confidence.
          deployConfidences.set(rec.id, StateConfidence.HIGH);
        } else if (state === "stowed") {
          // Stowed is inferred (no power + conditions favourable) — MEDIUM.
          deployConfidences.set(rec.id, StateConfidence.MEDIUM);
        } else {
          // Unknown: worst case for urgency (assume deployed).
          deployConfidences.set(rec.id, StateConfidence.NONE);
        }
      }

      // Publish all advisories
      app.debug("Publishing advisories...");
      // Render human-facing notification times in ship's time (the
      // onboard timezone published as `environment.time.timezoneOffset`
      // by @meri-imperiumi/signalk-ships-time), so a UTC-locked server
      // still surfaces crew-local clock times. Falls back to the host
      // timezone when the offset is unpublished. Reused for the recorded
      // advisory messages below.
      const localOffsetMinutes = shipsTimeOffsetMinutes();
      // Forecast status: which tier the current prediction is built on and
      // how many hours it actually covers (the effective horizon, which can
      // be shorter than the configured one when a tier returns fewer hours
      // or a stale cache is partially consumed). The effective horizon is
      // lastPrediction.length, which runPrediction caps to the forecast's
      // real coverage.
      const forecastSourceInfo = ingestionFSM.getSourceInfo();
      const validHours = predictionEngine.lastPrediction?.length ?? 0;
      // When that coverage ends: end of the last covered hour. Null when
      // there is no prediction.
      const weatherValidTo =
        validHours > 0 && predictionEngine.lastPrediction?.[0]?.time
          ? new Date(
              predictionEngine.lastPrediction[0].time.getTime() +
                validHours * 3600000,
            )
          : null;
      // Overall 24h energy outlook (surplus/rising/stable/deficit/critical)
      const energyOutlook = predictionEngine.getEnergyOutlook();
      // Estimated 24h solar production and house consumption from the
      // ideal track (first 24 covered hours)
      let solarWh24h = 0;
      let consumptionWh24h = 0;
      for (const p of (predictionEngine.lastPrediction || []).slice(0, 24)) {
        solarWh24h += p.idealSolarYieldWh || 0;
        consumptionWh24h += p.houseLoadWh || 0;
      }
      advisoryPublisher.publishAll({
        hourlyForecast: hourly,
        timeToFull,
        timeToEmpty,
        stowageOpportunity,
        combustionRecommendations,
        surplusOpportunity,
        opportunisticLoads: surplusConfig.opportunisticLoads || [],
        deploymentRecommendations,
        currentDeployStates,
        isNight,
        isUnderway: underway,
        deployConfidences,
        batterySoC: predictionEngine.getCurrentSoC(),
        weatherSource: forecastSourceInfo.source,
        validHours,
        weatherValidTo,
        energyOutlook,
        solarWh24h: validHours > 0 ? solarWh24h : null,
        consumptionWh24h: validHours > 0 ? consumptionWh24h : null,
        windGustMs: currentWindGustMs(),
        localOffsetMinutes,
        urgencyConfig: pluginConfig.notification?.urgency,
      });
      app.debug(`Advisories published successfully`);

      // Record the prediction cycle
      const forecastObjects = predictionEngine.getHourlyForecast();
      const weatherTier = forecastSourceInfo.tier || 1;
      await recorder?.recordCycle({
        timestamp: new Date(),
        weatherTier,
        forecast: forecastObjects,
        actions: hourly.flatMap((h) => h.actions || []),
        // Record the surplus/deficit/stowage advisories computed for this
        // cycle so the webapp's Events list can surface them per window.
        // Mirrors the messages broadcast as Signal K notifications above.
        advisories: buildCycleAdvisories({
          surplusOpportunity,
          combustionRecommendations,
          stowageOpportunity,
          opportunisticLoads: surplusConfig.opportunisticLoads || [],
          isLoadRunning: (load) => advisoryPublisher.isLoadRunning(load),
          localOffsetMinutes,
        }),
      });

      app.debug(`Prediction cycle complete: ${hourly.length} hours forecasted`);

      // Publish the current Wind Protection Factor at its own Signal K
      // path so other consumers and the instrument panel can see the
      // learned correction for this place. Only meaningful at rest; under
      // way the paths are cleared (no correction).
      publishWindProtection();

      // Update status line
      updateStatus();
    } catch (error) {
      app.error(`Prediction cycle failed: ${error.message}`);
    }
  }

  /**
   * Saves learning matrices to disk.
   *
   * @returns {Promise<void>}
   */
  async function saveMatricesToDisk() {
    const dataDir = app.getDataDirPath();

    try {
      const matrices = [];
      for (const [id, matrix] of solarMatrices) {
        matrices.push(matrix.toJSON());
      }

      await deps.saveMatrices(dataDir, matrices);
      app.debug(`Saved ${matrices.length} solar matrices`);
    } catch (error) {
      app.error(`Failed to save matrices: ${error.message}`);
    }

    // Save load profile
    try {
      await deps.saveLoadProfile(dataDir, predictionEngine?.loadProfile);
      app.debug(`Saved load profile`);
    } catch (error) {
      app.error(`Failed to save load profile: ${error.message}`);
    }

    // Save wind protection store
    if (windProtection) {
      try {
        await deps.saveWindProtection(dataDir, windProtection.toJSON());
        app.debug(
          `Saved wind protection store: ${windProtection.sizePlaces} places`,
        );
      } catch (error) {
        app.error(`Failed to save wind protection store: ${error.message}`);
      }
    }
  }

  /**
   * Processes a Signal K delta update for learning.
   *
   * @param {object} delta - Signal K delta
   * @returns {Promise<void>}
   */
  /** @type {Map<string, any>} */
  const deltaState = new Map();

  /** @type {Set<string>} */
  const solarPowerPaths = new Set();

  /** @type {Map<string, {speed: number, time: number}[]>} */
  const windHistory = new Map();
  const WIND_HISTORY_MS = 5 * 60 * 1000; // 5 minutes
  const WIND_SAMPLE_INTERVAL_MS = 30 * 1000; // 30 seconds

  /**
   * Recent speed-through-water samples (m/s) for the hydrogenerator
   * deploy/stow verdict: a momentary surf over the stow limit or a lull
   * below cut-in must not flip the recommendation when the sustained
   * speed is fine. Same window recipe as the wind history.
   *
   * @type {{speed: number, time: number}[]}
   */
  const stwHistory = [];
  const STW_HISTORY_MS = 10 * 60 * 1000; // 10 minutes
  const STW_SAMPLE_INTERVAL_MS = 30 * 1000; // 30 seconds

  /**
   * Last known detected deploy state per device, carried forward across
   * null (unknown) inference gaps. At night a deployable solar array
   * produces ~0 W so the per-sample inference yields null; without
   * carry-forward the 5-minute recordings would lose the pre-sunset state,
   * and a restart's recovery window would find no state to seed. We keep
   * the last known state here and write it into every recorded sample so
   * the recordings (and thus the restart seed) reflect the carried-forward
   * state rather than the raw per-sample inference.
   */
  const lastKnownDeployStates = new Map();

  /**
   * Wind Protection Factor learning state.
   *
   * Tracks the place the boat is currently resting in and when it arrived,
   * so learning only starts after the configured dwell time (excluding
   * arrival maneuvers). Reset whenever the boat leaves the resting state
   * or moves to a different place cell.
   */
  const wpfState = {
    /** @type {string|null} place key resolved at anchor-drop */
    placeKey: null,
    /** @type {number|null} timestamp (ms) the boat settled in this place */
    arrivedAt: null,
    /** @type {number|null} last WPF learning tick (ms), throttled */
    lastLearn: 0,
    /** @type {boolean} in-flight claim: one learning pass at a time */
    learning: false,
  };
  const WPF_LEARN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

  /**
   * Minimum age of the last prediction cycle for an uplink-online edge to
   * trigger another one. Below this, a recovered probe is treated as link
   * flapping rather than a connectivity recovery worth an immediate cycle.
   */
  const UPLINK_EDGE_CYCLE_MIN_GAP_MS = 10 * 60 * 1000; // 10 minutes

  /**
   * Delay before the first prediction cycle at startup, so
   * signalk-autostate has time to derive and publish navigation.state.
   * Without a known nav state the prediction is skipped (WPF only applies
   * at rest, and deploy recommendations need a known state).
   */
  const INITIAL_PREDICTION_DELAY_MS = 10 * 1000; // 10 seconds

  /**
   * Maximum age of a recorded sample whose deploy states are trusted as a
   * carry-forward fallback after a restart. Samples older than this are
   * ignored (the device may have changed state since), so a stale value
   * from a multi-day outage is not carried forward indefinitely. Six hours
   * covers a night-time restart (the common case: solar produces ~0 W at
   * night so the live inference yields null) while bounding staleness.
   */
  const SEED_FRESHNESS_MS = 6 * 60 * 60 * 1000; // 6 hours

  /**
   * Hard ceiling on samples fetched for deploy-state seeding — a full day
   * at the 5-min recording cadence, far above what the 6 h freshness window
   * can contain. Pure safety bound for the LIMIT on the newest-first read;
   * the freshness window, not this number, decides what is used.
   */
  const DEPLOY_SEED_MAX_SAMPLES = 288;

  /**
   * Rolling solar power samples per path for running averages.
   * @type {Map<string, {value: number, time: number}[]>}
   */
  const solarPowerHistory = new Map();
  const DEFAULT_LEARNING_INTERVAL_MS = 60 * 1000;
  const DEFAULT_POWER_AVERAGE_WINDOW_MS = 5 * 60 * 1000;

  let lastLearningRun = 0;
  let learningRunning = false;
  let learningPending = false;
  let learningTimer = null;
  let learningCycleCount = 0;

  /**
   * Processes a delta update.
   * Reads values from the delta and stores them in deltaState for later use.
   * Only triggers learning when solar power values are received.
   *
   * @param {object} delta - Signal K delta
   * @returns {Promise<void>}
   */
  async function processDelta(delta) {
    const learning = pluginConfig?.learning || DEFAULT_CONFIG.learning;

    try {
      // Track which solar power paths we saw in this delta
      const solarPowerDelta = [];

      // Update state from delta values - always cache, regardless of learning
      if (delta.updates) {
        for (const update of delta.updates) {
          if (!update.values) {
            continue;
          }

          for (const v of update.values) {
            // Sticky signals (navigation.state, propulsion.*.state,
            // navigation.position) persist until a new value arrives: an
            // empty/null update (some providers emit "" when the source drops
            // out) must not clear a previously known value. Carry the last
            // valid value forward until a real new value arrives.
            const sticky =
              v.path === "navigation.state" ||
              v.path === "navigation.position" ||
              PROPULSION_STATE_RE.test(v.path);
            // Sticky signals persist until a real new value arrives: an
            // empty/null update (some providers emit "" when the source
            // drops out) must never clear or initialize a sticky value,
            // otherwise downstream `?? app.getSelfPath(...)` falls through
            // to the (wrapped) server value while `deltaState` holds "".
            if (sticky && (v.value == null || v.value === "")) {
              continue;
            }
            deltaState.set(v.path, v.value);

            if (v.path === "navigation.position" && v.value) {
              // Update ingestionFSM position immediately
              if (ingestionFSM) {
                ingestionFSM.position = {
                  latitude: v.value.latitude,
                  longitude: v.value.longitude,
                };
              }

              // Trigger first prediction cycle once we have GPS
              if (!hasPosition) {
                hasPosition = true;
                app.debug(
                  `Got first GPS position: ${v.value.latitude.toFixed(4)}, ${v.value.longitude.toFixed(4)}, triggering prediction cycle`,
                );
                if (!hasRunPredictionWithPosition) {
                  hasRunPredictionWithPosition = true;
                  schedulePredictionCycle("Initial prediction cycle");
                }
              }
            }

            // Mirror uplink status into the ingestion FSM and trigger a
            // forecast fetch on the offline→online edge (work doc #15
            // update #1). Internet online = `network.internet.state` is
            // `online` or `metered`; `metered` additionally skips the
            // Open-Meteo download in favor of the Signal K Weather
            // provider (work doc #19).
            if (ingestionFSM && v.path === "network.internet.state") {
              const becameOnline = ingestionFSM.setUplinkStatus({
                internet:
                  deltaState.get("network.internet.state") ??
                  app.getSelfPath("network.internet.state"),
              });
              if (becameOnline) {
                app.debug("Uplink came online — triggering forecast fetch");
                // Flapping-link guard: signalk-internet toggles
                // offline↔online on every failed connectivity probe, and
                // each recovery edge used to trigger a full prediction
                // cycle — ~500 cycles/day measured in production (median
                // gap 82 s against the configured 15-min interval), each
                // writing a full cycle record to the store. Run the edge
                // cycle only when the last one is old enough that fresh
                // uplink data can actually change something; between edges
                // the scheduled cycle and the 1 h online fetch cap cover
                // the refresh.
                if (
                  Date.now() - lastPredictionCycleStartedAt >
                  UPLINK_EDGE_CYCLE_MIN_GAP_MS
                ) {
                  schedulePredictionCycle("Uplink-online prediction cycle");
                } else {
                  app.debug(
                    "Edge prediction cycle skipped: the last cycle is fresh",
                  );
                }
              }
            }

            // Track if this is a solar power path we care about
            if (solarPowerPaths.has(v.path)) {
              solarPowerDelta.push(v.path);

              // Record sample for running average (learning uses the
              // averaged value instead of the instantaneous reading)
              const powerW = toNumber(v.value);
              if (powerW != null) {
                const sampleTime = update.timestamp
                  ? new Date(update.timestamp).getTime()
                  : Date.now();
                const samples = solarPowerHistory.get(v.path) || [];
                samples.push({ value: powerW, time: sampleTime });
                // Retain the sustained stow-evidence trail's lookback (the
                // deploy-state inference weighs up to 45 min of zero-power
                // evidence); averagedPowerW and the learning window filter
                // down to their own shorter windows internally.
                const cutoff = sampleTime - STOW_TRAIL_LOOKBACK_MS;
                while (samples.length > 0 && samples[0].time < cutoff) {
                  samples.shift();
                }
                solarPowerHistory.set(v.path, samples);
              }
            }

            // Track speed-through-water history for the sustained-speed
            // hydrogenerator verdicts (mean over the window — see
            // observedStwMs)
            if (v.path === "navigation.speedThroughWater") {
              const speedMs = toNumber(v.value);
              if (speedMs != null) {
                const now = update.timestamp
                  ? new Date(update.timestamp).getTime()
                  : Date.now();
                if (
                  stwHistory.length === 0 ||
                  now - stwHistory[stwHistory.length - 1].time >=
                    STW_SAMPLE_INTERVAL_MS
                ) {
                  stwHistory.push({ speed: speedMs, time: now });
                  // Retain the sustained stow-evidence trail's lookback
                  // (observedStwMs filters down to its own 10-min window).
                  const cutoff = now - STOW_TRAIL_LOOKBACK_MS;
                  while (stwHistory.length > 0 && stwHistory[0].time < cutoff) {
                    stwHistory.shift();
                  }
                }
              }
            }

            // Track wind speed history for wind generator spin-up detection
            if (
              v.path === "environment.wind.speedApparent" ||
              v.path === "environment.wind.speedOverGround" ||
              v.path === "environment.wind.speedTrue"
            ) {
              // Use update timestamp if available, otherwise Date.now()
              const now = update.timestamp
                ? new Date(update.timestamp).getTime()
                : Date.now();
              const history = windHistory.get(v.path) || [];
              // Only sample if enough time since last sample
              if (
                history.length === 0 ||
                now - history[history.length - 1].time >=
                  WIND_SAMPLE_INTERVAL_MS
              ) {
                history.push({
                  speed: toKnots(v.value),
                  time: now,
                });
                // Trim to window — the sustained stow-evidence trail's
                // lookback (the deploy-state inference weighs up to 45 min
                // of wind evidence); averagedWindKnots and the gust
                // estimate filter down to their own shorter windows.
                const cutoff = now - STOW_TRAIL_LOOKBACK_MS;
                while (history.length > 0 && history[0].time < cutoff) {
                  history.shift();
                }
                windHistory.set(v.path, history);
              }
            }
          }
        }
      }

      // Wind Protection Factor learning: triggered by any wind reading
      // (speed, gust, or direction) while at rest. Throttled and
      // dwell-gated inside the learning function itself.
      const wpfConfig = pluginConfig?.windProtection;
      if (wpfConfig?.enabled !== false && ingestionFSM && windProtection) {
        const sawWind = delta.updates?.some((u) =>
          u.values?.some((v) => v.path.startsWith("environment.wind.")),
        );
        if (sawWind) {
          runWindProtectionLearning().catch((error) => {
            app.error(`Wind protection learning error: ${error.message}`);
          });
        }
      }

      // Only run learning if learning is enabled and we got a solar power reading
      if (!learning.enabled || !ingestionFSM) {
        return;
      }

      if (solarPowerDelta.length === 0) {
        return;
      }

      scheduleLearning();
    } catch (error) {
      app.error(`Failed to process delta for learning: ${error.message}`);
    }
  }

  /**
   * Schedules a learning cycle, throttled to the configured minimum
   * interval. Deltas arriving while a cycle is in progress or within the
   * throttle window set the pending flag so a trailing cycle runs with the
   * latest averaged values.
   *
   * @returns {void}
   */
  function scheduleLearning() {
    const learning = pluginConfig?.learning || DEFAULT_CONFIG.learning;
    const minIntervalMs =
      (learning.minIntervalSeconds ?? DEFAULT_LEARNING_INTERVAL_MS / 1000) *
      1000;

    if (learningTimer != null) {
      // A cycle is already scheduled; it will pick up the latest samples
      learningPending = true;
      return;
    }

    const wait = Math.max(0, lastLearningRun + minIntervalMs - Date.now());
    learningTimer = setTimeout(() => {
      learningTimer = null;
      runLearningCycle().catch((error) => {
        app.error(`Learning cycle error: ${error.message}`);
      });
    }, wait);
  }

  /**
   * Runs a single learning cycle, guarding against concurrent runs.
   *
   * @returns {Promise<void>}
   */
  async function runLearningCycle() {
    if (learningRunning) {
      learningPending = true;
      return;
    }
    learningRunning = true;
    lastLearningRun = Date.now();
    try {
      await processSolarLearning();
    } catch (error) {
      app.error(`Failed to process delta for learning: ${error.message}`);
    } finally {
      learningRunning = false;
      if (learningPending) {
        learningPending = false;
        scheduleLearning();
      }
    }
  }

  /**
   * Runs one learning pass over all configured solar arrays using the
   * running-average power values.
   *
   * @returns {Promise<void>}
   */
  async function processSolarLearning() {
    try {
      app.debug("Learning cycle starting...");

      // Resolve position once: needed both for the night gate below and
      // for the per-array sun position in the loop. Resolving it here (vs.
      // per-array inside the loop) avoids 5x duplicate work and lets us
      // short-circuit the whole cycle at night before fetching GHI or
      // iterating arrays. At night the sun is below the horizon, GHI is 0,
      // and every panel reads 0W — there is nothing to learn, so running
      // the cycle just emits a wall of "skipping" debug lines per delta.
      const pos = unwrapPosition(
        deltaState.get("navigation.position") ||
          app.getSelfPath("navigation.position"),
      );
      if (!pos || pos.latitude == null || pos.longitude == null) {
        app.debug("No GPS position, skipping learning cycle");
        return;
      }

      // Night gate: skip the whole cycle when the sun is at or below the
      // horizon. theoreticalPower() already returns 0 then and the
      // per-array `actualPowerW <= 0` guard would skip every array anyway,
      // but computing that requires fetching GHI and iterating all arrays —
      // pure noise on a cycle that fires on every solar-power delta.
      const sunPos = sunPosition(new Date(), pos.latitude, pos.longitude);
      if (wpfIsNight(sunPos.altitude)) {
        app.debug(
          `Sun below horizon (${((sunPos.altitude * 180) / Math.PI).toFixed(1)}°), skipping learning cycle`,
        );
        return;
      }

      // Get current GHI (will use cached forecast if available)
      const currentGHI = await ingestionFSM.getCurrentGHI();
      app.debug(
        `Current GHI: ${currentGHI.ghi.toFixed(0)} W/m², tier: ${currentGHI.tier}`,
      );

      // Get navigation state from delta state
      const navStateRaw =
        deltaState.get("navigation.state") ||
        app.getSelfPath("navigation.state");
      const navState =
        navStateRaw && typeof navStateRaw === "object"
          ? navStateRaw.value
          : navStateRaw;
      const isSailing = navState === "sailing";

      // Get AWA if sailing
      let awa = null;
      if (isSailing) {
        awa =
          deltaState.get("environment.wind.angleApparent") ||
          app.getSelfPath("environment.wind.angleApparent");
      }

      // Update each solar array
      const arrays = getActiveSolarArrays(pluginConfig);
      let updatedArrays = 0;
      app.debug(
        `Checking ${arrays.length} configured solar arrays for learning...`,
      );
      for (const array of arrays) {
        const powerPath = array.powerPath;
        if (!powerPath) {
          app.debug(`Array ${array.id}: no powerPath, skipping`);
          continue;
        }

        // Use running average of recent samples instead of the
        // instantaneous reading (cloud transients and fast MPPT swings
        // would otherwise dominate the EMA update)
        const samples = solarPowerHistory.get(powerPath) || [];
        const windowMs =
          (pluginConfig?.learning?.averageWindowSeconds ??
            DEFAULT_POWER_AVERAGE_WINDOW_MS / 1000) * 1000;
        const windowSamples = samples.filter(
          (s) => s.time >= Date.now() - windowMs,
        );
        const actualPowerW =
          windowSamples.length > 0
            ? windowSamples.reduce((sum, s) => sum + s.value, 0) /
              windowSamples.length
            : toNumber(deltaState.get(powerPath) || app.getSelfPath(powerPath));

        if (actualPowerW == null || actualPowerW <= 0) {
          app.debug(
            `Array ${array.id}: powerPath="${powerPath}" -> ${actualPowerW == null ? "null/no data" : actualPowerW + "W"}, skipping`,
          );
          continue;
        }

        app.debug(`Array ${array.id}: learning with ${actualPowerW}W output`);

        const deg = (rad) => ((rad * 180) / Math.PI).toFixed(1);
        app.debug(
          `Array ${array.id}: sun at ${deg(sunPos.azimuth)}° azimuth, ${deg(sunPos.altitude)}° altitude`,
        );

        // Get matrix
        const matrix = solarMatrices.get(array.id);
        if (!matrix) {
          continue;
        }

        // Build sanitization gate readings (prefer delta state, fall back to app.getSelfPath)
        const readings = {
          engineRunning: detectEngineRunning(
            deltaState,
            renewablePowerPaths(pluginConfig),
            getActiveEngines(pluginConfig),
            getHouseLoadPaths(pluginConfig?.houseLoadPaths),
          ),
          batterySoc:
            deltaState.get(
              pluginConfig.battery?.socPath ||
                "electrical.batteries.house.capacity.stateOfCharge",
            ) ||
            app.getSelfPath(
              pluginConfig.battery?.socPath ||
                "electrical.batteries.house.capacity.stateOfCharge",
            ),
          shorePowerConnected:
            deltaState.get("electrical.shore.power.connected") ||
            app.getSelfPath("electrical.shore.power.connected"),
          controllerMode: array.controllerModePath
            ? normalizeControllerMode(
                deltaState.get(array.controllerModePath) ||
                  app.getSelfPath(array.controllerModePath),
              )
            : null,
        };

        // Update matrix
        matrix.update({
          navState,
          actualPowerW,
          capacityWp: getActiveCapacity(array),
          ghi: currentGHI.ghi,
          sunAzimuthRad: sunPos.azimuth,
          sunElevationRad: sunPos.altitude,
          awaRad: awa,
          readings,
          maxSoc:
            pluginConfig?.learning?.maxSoc ?? DEFAULT_CONFIG.learning.maxSoc,
        });
        updatedArrays++;
      }

      if (updatedArrays > 0) {
        app.debug(`Learning cycle complete: updated ${updatedArrays} arrays`);
      }
      learningCycleCount++;
    } catch (error) {
      app.error(`Failed to process learning cycle: ${error.message}`);
    }
  }

  /**
   * Runs one Wind Protection Factor learning pass: compares measured wind
   * (height-normalized to the 10 m forecast reference) against the current
   * forecast for this hour and updates the per-place/per-sector EMA.
   *
   * Only learns while at rest (anchored or moored) and only after the boat
   * has dwelled in the current place cell for the configured dwell time,
   * so arrival maneuvers don't contaminate the factor. Under way, no
   * learning and no application (getWindProtection returns null).
   *
   * @returns {Promise<void>}
   */
  async function runWindProtectionLearning() {
    if (!windProtection || !ingestionFSM) return;

    // Only learn at rest
    const navStateRaw =
      deltaState.get("navigation.state") || app.getSelfPath("navigation.state");
    const navState =
      navStateRaw && typeof navStateRaw === "object"
        ? navStateRaw.value
        : navStateRaw;
    if (navState !== "anchored" && navState !== "moored") {
      wpfState.placeKey = null;
      wpfState.arrivedAt = null;
      return;
    }

    // Throttle: don't learn more often than the WPF interval
    const now = Date.now();
    if (now - wpfState.lastLearn < WPF_LEARN_INTERVAL_MS || wpfState.learning) {
      return;
    }
    // Claim the throttle slot synchronously, before any await. This
    // function is fired un-awaited on every wind-bearing delta and the
    // forecast fetch below yields — without the claim, every invocation
    // already past the gate completes once the fetch resolves, producing
    // a burst of duplicate observations (4-5 per gate opening measured in
    // production: each an extra recorder INSERT and an extra EMA update
    // on the same evidence, 5x the intended write volume). Failed
    // attempts do not consume the slot: lastLearn only advances on a
    // completed pass.
    wpfState.learning = true;
    try {
      await runWindProtectionLearningGated(now, navState);
    } finally {
      wpfState.learning = false;
    }
  }

  /**
   * One WPF learning attempt, past the throttle/in-flight gates.
   *
   * @param {number} now - Attempt timestamp (ms)
   * @param {string} navState - Resolved navigation state (anchored/moored)
   * @returns {Promise<void>}
   */
  async function runWindProtectionLearningGated(now, navState) {
    const cfg = pluginConfig?.windProtection || {};

    // Resolve position
    const pos = unwrapPosition(
      deltaState.get("navigation.position") ||
        app.getSelfPath("navigation.position"),
    );
    if (!pos || pos.latitude == null || pos.longitude == null) {
      return;
    }

    const cellSizeM = cfg.cellSizeM ?? 500;

    // Resolve the anchorage for the current position. resolvePlace matches
    // to the nearest known anchorage within the match radius, so a swing
    // on the anchor (or a nearby re-drop on a revisit) keeps the same key,
    // while a real relocation within a continuous at-rest session (e.g.
    // motoring into a marina, state flipping to moored early, then moving
    // to the slip 1.5 km away) resolves to a different key and restarts
    // the dwell window.
    const key = windProtection.resolvePlace(
      pos.latitude,
      pos.longitude,
      cellSizeM,
    );

    // Dwell gating: reset when the resolved place changes (the boat moved
    // to a different anchorage); only learn after the boat has been at this
    // anchorage long enough to exclude maneuvers and settle on the rode.
    const dwellMinutes = cfg.dwellMinutes ?? 15;
    if (wpfState.placeKey !== key) {
      wpfState.placeKey = key;
      wpfState.arrivedAt = now;
      app.debug(
        `WPF: at anchorage ${key} (${navState}), dwelling ${dwellMinutes}min before learning`,
      );
      return;
    }
    if (
      wpfState.arrivedAt == null ||
      now - wpfState.arrivedAt < dwellMinutes * 60000
    ) {
      return;
    }

    // Resolve measured wind. Preference chain (mirrors the rest of the
    // plugin): true wind first (at anchor apparent≈true, but current can
    // bias apparent wind, so true is preferred), then over-ground, then
    // apparent. All converted to knots.
    const measuredSpeedKnots =
      toKnots(
        deltaState.get("environment.wind.speedTrue") ||
          app.getSelfPath("environment.wind.speedTrue"),
      ) ??
      toKnots(
        deltaState.get("environment.wind.speedOverGround") ||
          app.getSelfPath("environment.wind.speedOverGround"),
      ) ??
      toKnots(
        deltaState.get("environment.wind.speedApparent") ||
          app.getSelfPath("environment.wind.speedApparent"),
      );
    if (measuredSpeedKnots == null) return;

    // Measured gust: there is no environment.wind.gust sensor on this
    // vessel, so the gust is taken as the max of recent wind speed
    // samples (mirroring signalk-meshtastic, which reports windGust as the
    // max of its speedOverGround sample window). We use the rolling
    // windHistory buffer across all wind speed paths, limited to a gust
    // window comparable to a forecast gust.
    const allWindHistory = [
      ...(windHistory.get("environment.wind.speedTrue") || []),
      ...(windHistory.get("environment.wind.speedOverGround") || []),
      ...(windHistory.get("environment.wind.speedApparent") || []),
    ];
    const gustWindowSamples = allWindHistory.filter(
      (s) => s.time >= now - WIND_HISTORY_MS,
    );
    const measuredGustKnots =
      gustWindowSamples.length >= 2
        ? Math.max(...gustWindowSamples.map((s) => s.speed))
        : null;

    // Forecast for the current hour: fetch (cached, fresh) and find the
    // point nearest now
    let forecast;
    try {
      forecast = await ingestionFSM.getForecast();
    } catch (error) {
      app.debug(`WPF: forecast unavailable, skipping: ${error.message}`);
      return;
    }
    const current = forecast.find(
      (p) => Math.abs(p.time.getTime() - now) < 1800000, // within 30 min
    );
    if (!current) return;

    // Never learn from a "forecast" whose wind is itself measured wind.
    // Without a real forecast (metered uplink: tier 1 is skipped by design;
    // no tier-2 weather provider; the on-disk restore older than its
    // staleness window) the FSM serves the stale-boundary hybrid (tier 3)
    // or the fallback tiers 3-5 (stale-boundary hybrid / Climatology /
    // Clear Sky), whose `windSpeedMs` is the latest-known
    // *measured* wind. Comparing measured wind against itself yields a
    // ratio of ~1 by construction and cements factor 1.0 ("no protection",
    // shown as WPF 100%) at exactly the anchorages visited without a real
    // forecast — when local shelter learning would matter most. Tiers 3+
    // never carry real forecast wind, so gate on the FSM's current tier
    // and wait for a real forecast (live fetch or on-disk restore).
    const forecastTier = ingestionFSM.currentTier ?? 0;
    if (forecastTier >= Tier.LOGBOOK) {
      app.debug(
        `WPF: forecast is tier ${forecastTier} (no real forecast wind) — skipping learning`,
      );
      return;
    }

    // The ingestion forecast is in m/s (engine canonical unit); the
    // learning pipeline works in knots (recorder on-disk format,
    // minForecastWindKnots threshold), so convert at this boundary.
    const forecastSpeed =
      current.windSpeedMs != null ? toKnots(current.windSpeedMs) : null;
    const forecastGust =
      current.gustSpeedMs != null ? toKnots(current.gustSpeedMs) : null;
    const windDirectionDeg = current.windDirectionDeg;
    if (forecastSpeed == null) return;

    // Height-normalize the measured reading from anemometer height to the
    // 10 m forecast reference before taking the ratio, so the factor
    // reflects place shelter rather than the masthead→10m offset
    const anemometerHeightM = resolveAnemometerHeight();
    const z0 = cfg.roughnessLength ?? DEFAULT_ROUGHNESS_LENGTH;
    const measuredSpeed10m = toForecastReference(
      measuredSpeedKnots,
      anemometerHeightM,
      z0,
    );
    const measuredGust10m =
      measuredGustKnots != null
        ? toForecastReference(measuredGustKnots, anemometerHeightM, z0)
        : null;

    // Day/night bin from the sun elevation at the vessel
    const { sunPosition } = require("./solar.js");
    const sunPos = sunPosition(new Date(now), pos.latitude, pos.longitude);
    const night = wpfIsNight(sunPos.altitude);

    const sector = sectorFromDeg(windDirectionDeg);

    const updated = windProtection.learn({
      placeKey: wpfState.placeKey,
      sector,
      night,
      measuredSpeed: measuredSpeed10m,
      forecastSpeed,
      measuredGust: measuredGust10m,
      forecastGust,
    });

    wpfState.lastLearn = now;
    if (updated) {
      // Pull the post-update factors so the record shows the learned
      // state of this place/sector after absorbing this observation
      const { speed: speedFactor, gust: gustFactor } =
        windProtection.getFactors(wpfState.placeKey, sector, night);
      app.debug(
        `WPF: learned ${wpfState.placeKey} sector ${sector} ${night ? "night" : "day"}: measured ${measuredSpeed10m.toFixed(1)}kn vs forecast ${forecastSpeed.toFixed(1)}kn (dir ${windDirectionDeg != null ? Math.round(windDirectionDeg) : "?"}°) → speed×${speedFactor.toFixed(2)} gust×${gustFactor.toFixed(2)}`,
      );

      // Record the observation so past anchorage wind protection is
      // queryable later (timeline webapp + offline backfill material)
      if (recorder) {
        await recorder.recordWindProtection({
          timestamp: new Date(now),
          placeKey: wpfState.placeKey,
          sector,
          night,
          measuredSpeedKnots: measuredSpeed10m,
          forecastSpeedKnots: forecastSpeed,
          measuredGustKnots: measuredGust10m,
          forecastGustKnots: forecastGust,
          windDirectionDeg: windDirectionDeg ?? null,
          speedFactor,
          gustFactor,
          position: { latitude: pos.latitude, longitude: pos.longitude },
          navState: navState,
          anemometerHeightM,
        });
      }
    }
  }

  /**
   * Records a 5-minute sample of current measured values.
   * Captures per-array power, per-generator power, SoC, house load, wind speed,
   * navigation state, and position.
   *
   * @returns {Promise<void>}
   */
  async function recordSample() {
    if (!recorder) {
      return;
    }

    // Get per-array power readings
    const arrays = {};
    for (const array of getActiveSolarArrays(pluginConfig)) {
      if (array.powerPath) {
        const powerW = toNumber(
          deltaState.get(array.powerPath) || app.getSelfPath(array.powerPath),
        );
        if (powerW != null) {
          arrays[array.id] = powerW;
        }
      }
    }

    // Get per-generator power readings
    const generators = {};
    for (const gen of getActiveGenerators(pluginConfig)) {
      if (gen.powerPath) {
        const powerW = toNumber(
          deltaState.get(gen.powerPath) || app.getSelfPath(gen.powerPath),
        );
        if (powerW != null) {
          generators[gen.id] = powerW;
        }
      }
    }

    // Get battery SoC
    const soc = currentSoC();

    // Get house load: the configured DC house load paths (Venus dcPower
    // default) plus the AC (inverter) paths — the same total the load
    // profile learns from (issue #7). A missing reading contributes
    // nothing, so a partially instrumented boat still records what it has.
    let houseLoadW = 0;
    for (const path of [
      ...getHouseLoadPaths(pluginConfig?.houseLoadPaths),
      ...getAcPowerPaths(pluginConfig?.acPowerPaths),
    ]) {
      houseLoadW +=
        toNumber(deltaState.get(path) || app.getSelfPath(path)) || 0;
    }

    // Get wind speed
    const windSpeedKnots =
      toKnots(
        deltaState.get("environment.wind.speedApparent") ||
          app.getSelfPath("environment.wind.speedApparent"),
      ) ||
      toKnots(
        deltaState.get("environment.wind.speedOverGround") ||
          app.getSelfPath("environment.wind.speedOverGround"),
      ) ||
      toKnots(
        deltaState.get("environment.wind.speedTrue") ||
          app.getSelfPath("environment.wind.speedTrue"),
      ) ||
      null;

    // Get navigation state
    const navStateRaw =
      deltaState.get("navigation.state") || app.getSelfPath("navigation.state");
    const navState =
      navStateRaw && typeof navStateRaw === "object"
        ? navStateRaw.value
        : navStateRaw || "unknown";

    // Get position
    const position = unwrapPosition(
      deltaState.get("navigation.position") ||
        app.getSelfPath("navigation.position"),
    );

    // Get speed through water (for hydro generator prediction)
    const stwKnots =
      toKnots(
        deltaState.get("navigation.speedThroughWater") ||
          app.getSelfPath("navigation.speedThroughWater"),
      ) || null;

    // Compute detected deploy/stow states for deployable devices using the
    // shared inference (same logic as runPredictionCycle's
    // currentDeployStates, but per-sample for persistence). Carry-forward
    // of the last known state across unknown (null) gaps is applied here so
    // the recording reflects the carried-forward state: a night-time sample
    // (0 W, sun down) keeps the last known deploy state instead of dropping
    // it, so a restart's recovery window can reseed it.
    const underway =
      navState === "sailing" ||
      navState === "motoring" ||
      navState === "under way";
    let sunUp = false;
    if (position && position.latitude != null) {
      const { sunPosition } = require("./solar.js");
      // Only treat 0 W as "stowed" when the sun is high enough that a
      // deployed panel would produce power. Near sunrise/sunset a deployed
      // panel naturally reads ~0 W.
      sunUp =
        sunPosition(new Date(), position.latitude, position.longitude ?? 0)
          .altitude > STOW_INFERENCE_MIN_SUN_ALT_RAD;
    }
    const deployStates = {};
    // Power evidence for deploy-state detection is a blend: a positive
    // instantaneous reading wins (deployment is confirmed immediately by
    // any producing sample), otherwise the 5-minute window average stands
    // in (stowage is only confirmed by sustained zero, so a single
    // quiet sample in flickery conditions cannot flip the state).
    const detectionPowerW = (powerPath) => {
      if (powerPath == null) return null;
      const inst = toNumber(
        deltaState.get(powerPath) || app.getSelfPath(powerPath),
      );
      if (inst != null && inst > 0) return inst;
      return averagedPowerW(powerPath) ?? inst;
    };
    for (const array of getActiveSolarArrays(pluginConfig)) {
      if (array.type !== "deployable") continue;
      const powerW = detectionPowerW(array.powerPath);
      const deployStateRaw =
        array.deployStatePath != null
          ? deltaState.get(array.deployStatePath) ||
            app.getSelfPath(array.deployStatePath)
          : null;
      const state = detectSolarArrayState(array, {
        powerW,
        deployStateRaw,
        sunUp,
        underway,
        previousState: lastKnownDeployStates.get(array.id) ?? null,
      });
      if (state != null) {
        deployStates[array.id] = state;
        lastKnownDeployStates.set(array.id, state);
      } else if (lastKnownDeployStates.has(array.id)) {
        deployStates[array.id] = lastKnownDeployStates.get(array.id);
      }
    }
    for (const gen of getActiveGenerators(pluginConfig)) {
      if (!gen.deployable) continue;
      const powerW = detectionPowerW(gen.powerPath);
      const deployStateRaw =
        gen.deployStatePath != null
          ? deltaState.get(gen.deployStatePath) ||
            app.getSelfPath(gen.deployStatePath)
          : null;
      // Wind evidence is the window average (like the live cycle): a
      // gusty instantaneous reading must not push the marginal band over
      // the stow-confirm threshold on a single sample. Falls back to the
      // instantaneous reading when no history exists.
      const { avgWindKnots } = averagedWindKnots(windSpeedKnots);
      const sustainedStwKnots = (() => {
        const sustainedMs = observedStwMs();
        return sustainedMs != null ? toKnots(sustainedMs) : stwKnots;
      })();
      // Sustained stow evidence: the recorded samples trail (the same 5-min
      // granularity the stored timeline carries) plus this recording as the
      // newest step. Stowage confirms only after the evidence has persisted
      // STOW_EVIDENCE_MIN_MS — and not while the battery is at the
      // generator's regulation SoC (a throttled deployed unit reads 0 W).
      const stowTrail = generatorStowTrail(gen, {
        powerW,
        windKnots: avgWindKnots ?? windSpeedKnots,
        stwKnots: sustainedStwKnots,
      });
      const stowEvidence = sustainedStowEvidenceMs(gen, stowTrail, soc);
      const state = detectGeneratorState(gen, {
        powerW,
        deployStateRaw,
        windKnots: avgWindKnots ?? windSpeedKnots,
        stwKnots: sustainedStwKnots,
        navState,
        underway,
        previousState: lastKnownDeployStates.get(gen.id) ?? null,
        stowEvidenceMs: stowEvidence,
      });
      if (state != null) {
        deployStates[gen.id] = state;
        lastKnownDeployStates.set(gen.id, state);
      } else if (lastKnownDeployStates.has(gen.id)) {
        deployStates[gen.id] = lastKnownDeployStates.get(gen.id);
      }
    }

    // Per-array charge controller modes (for the learning sanitization gate).
    // Recorded so offline backfill/eval can drop non-bulk ticks — the SoC
    // gate alone is unreliable because the shunt SoC drifts.
    const controllerModes = {};
    for (const array of getActiveSolarArrays(pluginConfig)) {
      if (!array.controllerModePath) continue;
      const modeRaw =
        deltaState.get(array.controllerModePath) ||
        app.getSelfPath(array.controllerModePath);
      const mode = normalizeControllerMode(modeRaw);
      if (mode != null) controllerModes[array.id] = mode;
    }

    // Apparent wind angle (sailing matrix input). Recorded so the sailing
    // bins can be validated against actuals offline. Stored in radians to
    // match the learning matrix API.
    const awaRaw =
      deltaState.get("environment.wind.angleApparent") ||
      app.getSelfPath("environment.wind.angleApparent");
    const awaRad = toNumber(
      awaRaw && typeof awaRaw === "object" ? awaRaw.value : awaRaw,
    );

    await recorder.recordSample({
      timestamp: new Date(),
      arrays,
      generators,
      soc,
      houseLoadW,
      windSpeedKnots,
      navState,
      position,
      stwKnots,
      deployStates,
      controllerModes,
      awaRad,
    });
  }

  /**
   * Subscribes to Signal K delta updates.
   *
   * @returns {void}
   */
  function subscribeToDeltas() {
    // Collect deploy state and power paths from configured devices
    const extraPaths = [];
    for (const array of getActiveSolarArrays(pluginConfig)) {
      if (array.deployStatePath) {
        extraPaths.push(array.deployStatePath);
      }
      if (array.powerPath) {
        extraPaths.push(array.powerPath);
      }
    }
    for (const gen of getActiveGenerators(pluginConfig)) {
      if (gen.deployStatePath) {
        extraPaths.push(gen.deployStatePath);
      }
      if (gen.powerPath) {
        extraPaths.push(gen.powerPath);
      }
    }
    for (const engine of getActiveEngines(pluginConfig)) {
      if (engine.alternatorPowerPath) {
        extraPaths.push(engine.alternatorPowerPath);
      }
      if (engine.alternatorModePath) {
        extraPaths.push(engine.alternatorModePath);
      }
    }
    // AC (inverter) consumption paths for the load profile — configured
    // per boat instead of a hardcoded Venus path (VE.Bus default when unset)
    extraPaths.push(...getAcPowerPaths(pluginConfig?.acPowerPaths));
    // DC house load paths (Venus dcPower default) — configurable per boat
    // (issue #7), so not in the static subscription list
    extraPaths.push(...getHouseLoadPaths(pluginConfig?.houseLoadPaths));

    const allPaths = [...SUBSCRIPTION_PATHS, ...extraPaths];
    const subscription = {
      context: "vessels.self",
      subscribe: allPaths.map((path) => ({ path })),
    };

    app.subscriptionmanager.subscribe(
      subscription,
      unsubscribes,
      (subscriptionError) => {
        app.error(`Subscription error: ${subscriptionError}`);
      },
      (delta) => {
        processDelta(delta).catch((error) => {
          app.error(`Delta processing error: ${error.message}`);
        });
      },
    );
    app.debug(
      `Delta subscription established, ${unsubscribes.length} unsubscribes registered`,
    );
  }

  /** @type {Plugin} */
  const plugin = {
    id: "signalk-energy-predictor",
    name: "Energy Predictor",
    description:
      "Predictive energy management with offline-first incremental learning",

    /**
     * Starts the plugin.
     *
     * @param {object} config - Plugin configuration
     * @param {Function} restart - Restart callback
     */
    async start(config, restart) {
      app.debug("Starting Energy Predictor plugin");

      // Validate configuration
      const { warnings } = deps.validateConfig(config);

      // Log validation warnings
      for (const warning of warnings) {
        app.warn(warning);
      }

      // Store config for later use
      pluginConfig = config || DEFAULT_CONFIG;

      // Reset position tracking flags
      hasPosition = false;
      hasRunPredictionWithPosition = false;
      // Re-arm background cycles (a stopped plugin may be restarted)
      pluginStopped = false;

      // Populate solar power paths set for delta filtering
      solarPowerPaths.clear();
      solarPowerHistory.clear();
      lastLearningRun = 0;
      learningRunning = false;
      learningPending = false;
      learningCycleCount = 0;
      if (learningTimer != null) {
        clearTimeout(learningTimer);
        learningTimer = null;
      }
      for (const array of getActiveSolarArrays(config)) {
        if (array.powerPath) {
          solarPowerPaths.add(array.powerPath);
        }
      }
      // Generator power paths are tracked in the same history map so the
      // deploy-state inference can read a window average instead of an
      // instantaneous flicker (a hydro producing 0↔20 W at the cut-in
      // speed flipped its detected state 78 times over the 2026-08-30 –
      // 09-05 passage).
      for (const gen of getActiveGenerators(config)) {
        if (gen.powerPath) {
          solarPowerPaths.add(gen.powerPath);
        }
      }
      app.debug(
        `Tracking ${solarPowerPaths.size} power paths for learning triggers and deploy-state averaging`,
      );

      // Initialize components
      ingestionFSM = new deps.IngestionFSM(app, {
        forecastHours: config.weather?.forecastHours,
        forecastCacheHours: config.weather?.forecastCacheHours,
        meteredRefreshHours: config.weather?.meteredRefreshHours,
        dataDir: app.getDataDirPath(),
      });
      advisoryPublisher = new deps.AdvisoryPublisher(app, plugin.id);
      // Publish metadata (units, labels, descriptions) for the paths this
      // plugin emits, once at startup. Per-device deployment meta is emitted
      // for each configured deployable device.
      const metaDevices = [
        ...getActiveSolarArrays(config).map((a) => ({
          id: a.id,
          type: "solar-deployable",
        })),
        ...getActiveGenerators(config).map((g) => ({
          id: g.id,
          type: "mechanical",
        })),
        ...getActiveGensets(config).map((g) => ({
          id: g.id,
          type: "genset",
        })),
        ...getActiveEngines(config).map((e) => ({
          id: e.id,
          type: "engine",
        })),
      ];
      advisoryPublisher.sendMeta(metaDevices);

      // Initialize the record store (SQLite) and import any legacy
      // NDJSON recordings once — the importer is idempotent per file
      // (done-list), so a crash mid-import resumes on the next start
      const dataDir = app.getDataDirPath();
      const recordingConfig = config.recording || {};
      recorder = new deps.Recorder(app, dataDir, recordingConfig);
      recorder.open();
      try {
        const migration = await deps.migrateNdjsonRecordings({
          app,
          store: recorder,
          dataDir,
        });
        if (migration.imported > 0) {
          app.setPluginStatus?.(
            `Imported ${migration.imported} NDJSON records from ${migration.files} day file(s)` +
              (migration.renamed
                ? " (originals kept in recordings-ndjson/)"
                : ""),
          );
        }
      } catch (error) {
        app.error(
          `NDJSON import failed (will retry next start): ${error.message}`,
        );
      }
      recorder.startPruneInterval();
      app.debug(
        `Record store initialized: enabled=${recorder.enabled}, retentionDays=${recorder.retentionDays}`,
      );

      await initializeMatrices(config);

      // Configure prediction engine
      const battery = config.battery || DEFAULT_CONFIG.battery;
      predictionEngine = new deps.PredictionEngine({
        battery,
        solarArrays: getActiveSolarArrays(config).map((a) => ({
          ...a,
          capacityWp: getActiveCapacity(a),
        })),
        mechanicalGenerators: getActiveGenerators(config),
        gensets: getActiveGensets(config),
        engines: getActiveEngines(config),
        combustionConfig: config.combustion,
        // Dynamic any-engine detection: scans every subscribed propulsion
        // instance (arbitrary names — "port"/"starboard" work without
        // listing them twice in config), falling back to the battery-shunt
        // charging signature on boats without propulsion instrumentation
        // (Victron-only setups) so motoring is never invisible to the model.
        getEngineRunning: () =>
          detectEngineRunning(
            deltaState,
            renewablePowerPaths(pluginConfig),
            getActiveEngines(pluginConfig),
            getHouseLoadPaths(pluginConfig?.houseLoadPaths),
          ),
        // Surplus-mode detector for the consumption-learning gate
        // (LoadProfile): inside a forecast surplus window, or with an
        // instrumented elective load running, samples reflect opportunistic
        // consumption rather than baseline draw. The load-running backstop
        // catches loads run outside or past a forecast window.
        isSurplusActive: () =>
          isInSurplusWindow(lastSurplusWindow) ||
          (pluginConfig?.surplus?.opportunisticLoads || []).some(
            (load) => advisoryPublisher?.isLoadRunning(load) === true,
          ),
        // Observed (live) wind gust in m/s — max of recent speed samples.
        // Reality overrides forecast for the current-hour stow verdict: a
        // real gust at the limit must drive a "stow now" even when the
        // forecast says it's calm.
        getObservedGustMs: () => currentWindGustMs(),
        // Sustained (window-averaged) speed through water for the
        // hydrogenerator verdicts — surfs and lulls must not flip them.
        getObservedStwMs: () => observedStwMs(),
        getEfficiency,
        getSelfPath: (path) => deltaState.get(path) ?? app.getSelfPath(path),
        getWindProtection,
        getDisplayName,
        app,
        loadProfileConfig: config.loadProfile || {},
        windProtectionConfig: config.windProtection || {},
        predictionHours: config.weather?.forecastHours,
        // AC (inverter) consumption paths for the load profile's AC bins
        acPowerPaths: getAcPowerPaths(config.acPowerPaths),
        // DC house load paths for the load profile's DC bins
        houseLoadPaths: getHouseLoadPaths(config.houseLoadPaths),
        houseLoadIncludesCharging: config.houseLoadIncludesCharging,
        // Optional polar speed model (refreshed each prediction cycle
        // from the active `polars` resource; null when unavailable)
        getPolarModel: () => polarModel,
      });

      await initializeLoadProfile();
      await initializeWindProtection(config);

      // Seed deltaState with the last-known sticky signals (nav state,
      // position) from the most recent recording so the first prediction
      // cycle (10 s from now) doesn't read "unknown" before a
      // signalk-autostate delta has arrived. Sticky signals persist until a
      // real new value arrives, so a fresh server start would otherwise
      // lose the carried-forward state the plugin had before the restart.
      // app.getSelfPath may also be empty if autostate hasn't published yet.
      await seedStickyStateFromRecordings(config);

      // Seed the in-memory carry-forward for detected deploy states from
      // the most recent sample recording, so the post-restart 5-minute
      // samples continue the carried-forward chain (a night-time sample
      // with no live evidence keeps the last known state). Without this,
      // a restart at night would lose the chain until the next definite
      // (daytime) reading.
      const seededDeploy = await getLastDeployStates();
      if (seededDeploy) {
        for (const [id, state] of Object.entries(seededDeploy)) {
          if (state === "deployed" || state === "stowed") {
            lastKnownDeployStates.set(id, state);
          }
        }
      }

      // Subscribe to Signal K updates
      subscribeToDeltas();

      // Start periodic update cycle
      const updateInterval =
        (config.updateIntervalMinutes || DEFAULT_CONFIG.updateIntervalMinutes) *
        60000;
      app.debug(
        `Scheduling prediction cycle every ${updateInterval / 60000} minutes`,
      );
      updateIntervalId = setInterval(() => {
        app.debug(`Running scheduled prediction cycle...`);
        schedulePredictionCycle("Scheduled prediction cycle");
      }, updateInterval);

      // Start periodic save cycle
      const learning = config.learning || DEFAULT_CONFIG.learning;
      const saveInterval =
        (learning.saveIntervalMinutes ||
          DEFAULT_CONFIG.learning.saveIntervalMinutes) * 60000;
      app.debug(`Scheduling matrix save every ${saveInterval / 60000} minutes`);
      saveIntervalId = setInterval(() => {
        app.debug(`Saving matrices to disk...`);
        saveMatricesToDisk().catch((error) => {
          app.error(`Save cycle error: ${error.message}`);
        });
      }, saveInterval);

      // Start 5-minute sample recording interval
      const sampleIntervalMs = 5 * 60 * 1000;
      app.debug(
        `Scheduling sample recording every ${sampleIntervalMs / 1000} seconds`,
      );
      sampleIntervalId = setInterval(() => {
        recordSample().catch((error) => {
          app.error(`Sample recording error: ${error.message}`);
        });
      }, sampleIntervalMs);

      // Run initial prediction after a short delay so signalk-autostate
      // (which derives navigation.state from GPS movement) has had time to
      // start and publish. Without nav state the prediction would be
      // skipped (WPF only applies at rest, deploy recommendations need a
      // known state) and the first cycle would emit nothing useful.
      app.debug(
        `Scheduling initial prediction in ${INITIAL_PREDICTION_DELAY_MS}ms...`,
      );
      initialPredictionTimer = setTimeout(() => {
        schedulePredictionCycle("Initial prediction cycle");
      }, INITIAL_PREDICTION_DELAY_MS);

      // Set initial status
      const activeSolar = getActiveSolarArrays(pluginConfig).filter(
        (a) => a.enabled !== false,
      ).length;
      const activeGenerators = getActiveGenerators(pluginConfig).filter(
        (g) => g.enabled !== false,
      ).length;
      if (setStatus) {
        setStatus(
          `Ready. Learning: ${activeSolar} solar array${activeSolar !== 1 ? "s" : ""}, ${solarMatrices.size} matrices, ${activeGenerators} generator${activeGenerators !== 1 ? "s" : ""} configured`,
        );
      }

      app.debug("Energy Predictor plugin started");
    },

    /**
     * Stops the plugin.
     */
    async stop() {
      app.debug("Stopping Energy Predictor plugin");

      // Halt new background work: cycles scheduled after this bail out at
      // their entry (or mid-cycle) check instead of writing post-stop.
      pluginStopped = true;

      // Clear intervals
      if (updateIntervalId) {
        clearInterval(updateIntervalId);
        updateIntervalId = null;
      }

      if (saveIntervalId) {
        clearInterval(saveIntervalId);
        saveIntervalId = null;
      }

      if (learningTimer != null) {
        clearTimeout(learningTimer);
        learningTimer = null;
      }

      if (sampleIntervalId) {
        clearInterval(sampleIntervalId);
        sampleIntervalId = null;
      }

      // Cancel the not-yet-fired initial prediction so it cannot run
      // (and write to the data directory) after shutdown
      if (initialPredictionTimer != null) {
        clearTimeout(initialPredictionTimer);
        initialPredictionTimer = null;
      }

      // Stop record store
      if (recorder) {
        recorder.stopPruneInterval();
        recorder.close();
        recorder = null;
      }

      // Reset surplus-window tracking (consumption-learning gate)
      lastSurplusWindow = null;

      // Unsubscribe from deltas
      for (const unsubscribe of unsubscribes) {
        unsubscribe();
      }
      unsubscribes.length = 0;

      // Wait for in-flight prediction cycles so their (weather-cache)
      // writes complete before the data directory goes away
      if (activePredictionCycles.size > 0) {
        app.debug(
          `Waiting for ${activePredictionCycles.size} in-flight prediction cycle(s)...`,
        );
        await Promise.allSettled([...activePredictionCycles]);
      }

      // Clear notifications
      if (advisoryPublisher) {
        advisoryPublisher.clearAll();
      }

      // Save matrices on shutdown and build final status
      await saveMatricesToDisk();

      // Build final status
      let totalBins = 0;
      for (const matrix of solarMatrices.values()) {
        totalBins += matrix.anchored.size + matrix.sailing.size;
      }
      const finalStatus =
        totalBins > 0
          ? `Stopped. Learning: ${solarMatrices.size} arrays, ${totalBins} efficiency bins saved`
          : "Stopped";
      if (setStatus) {
        setStatus(finalStatus);
      }

      app.debug("Energy Predictor plugin stopped");
    },

    /**
     * Returns the JSON Schema for configuration.
     *
     * @returns {object} JSON Schema
     */
    schema() {
      return buildPluginSchema();
    },

    /**
     * Registers REST API routes under the plugin router root
     * (`/plugins/<id>/api/...`).
     *
     * @param {object} router - Express router
     * @returns {void}
     */
    registerWithRouter(router) {
      deps.registerApiRoutes(router, {
        app,
        getConfig: () => pluginConfig,
        // Read per request — Signal K registers the router once at plugin
        // registration and never re-registers it on a configuration-save
        // restart, so a captured store would go stale (closed) after the
        // first config edit and every endpoint would answer
        // "RecordStore is not open (call open() first)".
        getStore: () => recorder,
        dataDir: app.getDataDirPath(),
        getWindProtection: () => windProtection,
        // Uplink state for the retro-weather background warm: archive
        // weather is only fetched on our own initiative while online and
        // unmetered (same rule as the forecast tiers, work doc #19)
        getUplinkStatus: () => ({
          online: Boolean(ingestionFSM?.uplinkOnline),
          metered: Boolean(ingestionFSM?.uplinkMetered),
        }),
      });
      app.debug("REST API routes registered");
    },

    /**
     * Returns the plugin's OpenAPI specification.
     *
     * @returns {object} OpenAPI 3 document
     */
    getOpenApi() {
      return openApiSpec;
    },
  };

  // Expose internals for testing
  plugin.__getInternals = () => ({
    ingestionFSM,
    predictionEngine,
    advisoryPublisher,
    recorder,
    solarMatrices,
    runPredictionCycle,
    recordSample,
    resolveWindProtectionContext,
    publishWindProtection,
    runWindProtectionLearning,
    shipsTimeOffsetMinutes,
    get wpfState() {
      return wpfState;
    },
    buildCycleAdvisories,
    getActiveEngines,
    getActiveGensets,
    get windProtection() {
      return windProtection;
    },
    get learningCycleCount() {
      return learningCycleCount;
    },
  });

  // Export dependencies for testing
  plugin.deps = deps;

  return plugin;
};
