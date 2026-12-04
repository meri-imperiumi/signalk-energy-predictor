/**
 * JSON Schema for Signal K Energy Predictor plugin configuration.
 * Generates Admin UI form for configuring battery, solar arrays, and generators.
 *
 * @file schema.js
 */

const { DEFAULT_TIER_SETTINGS } = require("./combustion.js");

/**
 * Default Signal K paths for AC (inverter) power consumption. The Venus
 * plugin exposes the VE.Bus inverter's DC draw here — the standard source
 * on Victron installations. Boats whose primary inverter is not on VE.Bus
 * override this with their own path(s) in configuration.
 */
const DEFAULT_AC_POWER_PATHS = ["electrical.venus.vebusDcPower"];

const DEFAULT_HOUSE_LOAD_PATHS = ["electrical.venus.dcPower"];

/**
 * Normalizes the configured AC power paths: keeps non-empty strings,
 * deduplicates, and falls back to the VE.Bus default when none are
 * configured (pre-schema-default configs keep working).
 *
 * @param {unknown} acPowerPaths - Raw `acPowerPaths` config value
 * @returns {string[]} AC power paths to read and subscribe to
 */
function getAcPowerPaths(acPowerPaths) {
  const paths = Array.isArray(acPowerPaths)
    ? acPowerPaths
        .filter((p) => typeof p === "string" && p.trim().length > 0)
        .map((p) => p.trim())
    : [];
  return paths.length > 0 ? [...new Set(paths)] : [...DEFAULT_AC_POWER_PATHS];
}

/**
 * Normalizes the configured DC house load paths: keeps non-empty
 * strings, deduplicates, and falls back to the Venus default when none
 * are configured (pre-schema-default configs keep working).
 *
 * @param {unknown} houseLoadPaths - Raw `houseLoadPaths` config value
 * @returns {string[]} House load paths to read and subscribe to
 */
function getHouseLoadPaths(houseLoadPaths) {
  const paths = Array.isArray(houseLoadPaths)
    ? houseLoadPaths
        .filter((p) => typeof p === "string" && p.trim().length > 0)
        .map((p) => p.trim())
    : [];
  return paths.length > 0 ? [...new Set(paths)] : [...DEFAULT_HOUSE_LOAD_PATHS];
}

/**
 * Builds the per-tier property set for the combustion run-discipline
 * config (see plugin/combustion.js #11). Defaults mirror
 * DEFAULT_TIER_SETTINGS so the Admin UI shows what the engine does.
 *
 * @param {"genset"|"engine"} tier
 * @returns {object} JSON Schema properties object
 */
function tierSettings(tier) {
  const d = DEFAULT_TIER_SETTINGS[tier] || DEFAULT_TIER_SETTINGS.engine;
  const props = {
    sustainedHours: {
      type: "number",
      title: "Sustained Violation Hours",
      description:
        "Recommend a run only when the projected SoC stays below the minimum safe floor for at least this many consecutive hours (a bank already below the floor deploys immediately)",
      default: d.sustainedHours,
      minimum: 1,
      maximum: 24,
    },
    minRunMinutes: {
      type: "number",
      title: "Minimum Run",
      description:
        "Shortest useful run in minutes — never start the source for less (engines dislike short cold runs)",
      default: d.minRunMinutes,
      minimum: 0,
      maximum: 480,
    },
    cooldownHours: {
      type: "number",
      title: "Cooldown",
      description:
        "After a detected run ends, suppress new run recommendations for this many hours (engines dislike frequent cold starts)",
      default: d.cooldownHours,
      minimum: 0,
      maximum: 48,
    },
    socMargin: {
      type: "number",
      title: "Batch SoC Margin",
      description:
        "Run until SoC reaches floor + this margin (fraction) — finish the batch, don't stop the moment the floor is cleared",
      default: d.socMargin,
      minimum: 0,
      maximum: 0.5,
    },
  };
  if (d.nightHold !== undefined) {
    props.nightHold = {
      type: "boolean",
      title: "Hold at Night",
      description:
        "At night, prefer waiting for the morning solar window when the SoC floor isn't breached before sunrise (a bank already below the floor still deploys immediately)",
      default: d.nightHold,
    };
  }
  return props;
}

/**
 * Builds the JSON Schema for the plugin configuration.
 *
 * @returns {object} JSON Schema object
 */
function buildPluginSchema() {
  return {
    type: "object",
    title: "Energy Predictor Configuration",
    description:
      "Configure battery, solar arrays, and mechanical generators for energy prediction",
    properties: {
      updateIntervalMinutes: {
        type: "number",
        title: "Update Interval",
        description: "How often to recalculate forecasts (minutes)",
        default: 60,
        minimum: 5,
        maximum: 60,
      },
      battery: {
        type: "object",
        title: "Battery Configuration",
        properties: {
          capacityAh: {
            type: "number",
            title: "Battery Capacity",
            description: "House battery capacity in amp-hours",
            default: 400,
            minimum: 1,
          },
          systemVoltage: {
            type: "number",
            title: "System Voltage",
            description: "System voltage in volts (12, 24, or 48)",
            default: 12,
            enum: [12, 24, 48],
          },
          minSafeSoC: {
            type: "number",
            title: "Minimum Safe SoC",
            description: "Minimum safe state of charge (0-1, where 1 is full)",
            default: 0.2,
            minimum: 0.05,
            maximum: 0.5,
          },
          chemistry: {
            type: "string",
            title: "Battery Chemistry",
            description:
              "Battery chemistry. Sets the critical-SoC threshold for the 24h energy outlook status: LiFePO4 30%, lead-acid 45%",
            default: "lifepo4",
            enum: ["lifepo4", "lead-acid"],
          },
          socPath: {
            type: "string",
            title: "SoC Path",
            description: "Signal K path for battery state of charge",
            default: "electrical.batteries.house.capacity.stateOfCharge",
          },
        },
        required: ["capacityAh", "systemVoltage", "minSafeSoC"],
      },
      houseLoadPaths: {
        type: "array",
        title: "House Load Paths",
        description:
          "Signal K paths for the DC house load in watts, summed — with the Venus dcPower meaning (net battery shunt plus directly-fed solar, i.e. /Dc/System/Power): DC loads excluding inverter draw, which belongs in AC Power Paths. The default covers a Victron Venus device; boats without one should list the path their calculation plugin publishes the DC system power on",
        items: {
          type: "string",
          title: "House Load Path",
          minLength: 1,
        },
        default: DEFAULT_HOUSE_LOAD_PATHS,
      },
      houseLoadIncludesCharging: {
        type: "boolean",
        title: "DC Load Already Accounts for Charging",
        description:
          "Enable when House Load Paths already account for all charging sources, such as DCSystemAggregator output. Wind/hydro power will not be added again during live learning or history replay. Rebuild the load profile after changing this setting",
        default: false,
      },
      acPowerPaths: {
        type: "array",
        title: "AC Power Paths",
        description:
          "Signal K paths for AC power consumption in watts — read side by side with the DC house load to learn the load profile's AC component. All paths are summed, so a boat with several inverters can list them all. The default covers a Victron VE.Bus inverter; boats whose primary inverter is not on VE.Bus should set their inverter's power path here",
        items: {
          type: "string",
          title: "AC Power Path",
          minLength: 1,
        },
        default: DEFAULT_AC_POWER_PATHS,
      },
      engines: {
        type: "array",
        title: "Propulsion Engines",
        description:
          "Propulsion engines (0+; monohulls usually one, catamarans often port + starboard). The engine is a high-reluctance deployable generator: recommended only when a sustained deficit leaves no renewable recovery path. Engine IDs are Signal K propulsion instance names — use whatever your vessel has (main, port, starboard, …)",
        items: {
          type: "object",
          title: "Engine",
          properties: {
            id: {
              type: "string",
              title: "Engine ID",
              description:
                "Signal K propulsion instance name (e.g., 'main', 'port', 'starboard')",
              minLength: 1,
            },
            name: {
              type: "string",
              title: "Display Name",
              description: "Human-readable name for advisories",
              default: "",
            },
            alternatorWatts: {
              type: "number",
              title: "Alternator Output",
              description:
                "Expected alternator output when this engine runs (watts). 0 for electric drives or engines without an alternator — they are consumers and never recommended as generators. When an alternator power path is configured but this is 0, the measured output stands in",
              default: 0,
              minimum: 0,
            },
            alternatorPowerPath: {
              type: "string",
              title: "Alternator Power Path",
              description:
                "Signal K path for measured alternator/DC-DC charger output (watts), e.g. electrical.chargers.alternator.power. A readable positive output marks the engine as running even without propulsion instrumentation, and when Alternator Output is 0 the measured watts model the ideal track",
              default: "",
            },
            alternatorModePath: {
              type: "string",
              title: "Alternator Charging Mode Path",
              description:
                "Signal K path for the charger's charging mode (e.g. electrical.chargers.alternator.chargingMode — bulk/absorption/float/off). Any active mode marks the engine as running; unlike power, the mode stays truthful when the charger tapers in absorption or float while the engine still runs",
              default: "",
            },
            enabled: {
              type: "boolean",
              title: "Enabled",
              description: "Enable this engine for prediction",
              default: true,
            },
          },
          required: ["id"],
        },
      },
      gensets: {
        type: "array",
        title: "Gensets",
        description:
          "Dedicated generators (diesel/DC generator, fuel cell). Most boats have none. A genset is the designated charger: it deploys before the main engine (night runs and at-anchor charging are unremarkable for it), still behind renewables",
        items: {
          type: "object",
          title: "Genset",
          properties: {
            id: {
              type: "string",
              title: "Genset ID",
              description: "Unique identifier (e.g., 'dc-generator')",
              minLength: 1,
            },
            name: {
              type: "string",
              title: "Display Name",
              description: "Human-readable name for advisories",
              default: "",
            },
            outputWatts: {
              type: "number",
              title: "Output",
              description: "Charging output in watts",
              minimum: 1,
            },
            statePath: {
              type: "string",
              title: "State Path",
              description:
                "Signal K path for the genset state (e.g., electrical.generators.0.state). Values matching 'On Values' mean running",
            },
            onValues: {
              type: "string",
              title: "On Values",
              description:
                "Comma-separated state values meaning running (default: started,on,online,running,active)",
            },
            powerPath: {
              type: "string",
              title: "Power Path",
              description:
                "Signal K path for the genset power output (watts). Positive output means running; used when no state path is set",
            },
            enabled: {
              type: "boolean",
              title: "Enabled",
              description: "Enable this genset for prediction",
              default: true,
            },
          },
          required: ["id", "outputWatts"],
        },
      },
      combustion: {
        type: "object",
        title: "Combustion Run Discipline",
        description:
          "How reluctantly the genset and the main engine are recommended as generators (#11). Deficit escalates renewables → genset → engine; each tier deploys only on a sustained violation, runs a useful batch, then cools down",
        properties: {
          genset: {
            type: "object",
            title: "Genset Tier",
            properties: tierSettings("genset"),
          },
          engine: {
            type: "object",
            title: "Engine Tier",
            properties: tierSettings("engine"),
          },
        },
      },
      solarArrays: {
        type: "array",
        title: "Solar Arrays",
        description: "Configure your solar panels and deployable arrays",
        items: {
          type: "object",
          title: "Solar Array",
          properties: {
            id: {
              type: "string",
              title: "Array ID",
              description: "Unique identifier (e.g., 'cabin-roof', 'flinsail')",
              minLength: 1,
            },
            name: {
              type: "string",
              title: "Display Name",
              description: "Human-readable name for advisories",
              default: "",
            },
            type: {
              type: "string",
              title: "Array Type",
              description: "Fixed panels or deployable sail-like array",
              enum: ["fixed", "deployable"],
              default: "fixed",
            },
            powerPath: {
              type: "string",
              title: "Power Path",
              description: "Signal K path for power output reading (watts)",
            },
            controllerModePath: {
              type: "string",
              title: "Controller Mode Path",
              description:
                "Signal K path for charge controller mode (optional, for sanitization)",
            },
            deployStatePath: {
              type: "string",
              title: "Deploy State Path",
              description:
                "Signal K path for current deploy/stow state (optional). Used to detect if change is needed.",
            },
            gustLimitKnots: {
              type: "number",
              title: "Gust Limit",
              description:
                "Wind gust threshold for stowing deployable arrays (knots)",
              default: 20,
              minimum: 10,
              maximum: 50,
            },
            gustHysteresisKnots: {
              type: "number",
              title: "Gust Hysteresis",
              description:
                "Redeploy only after gusts drop this far below the limit (knots)",
              default: 2,
              minimum: 0,
              maximum: 10,
            },
            reluctance: {
              type: "string",
              title: "Reluctance to deploy",
              description:
                "How willing the crew is to deploy/stow this source. Low: deploy even for an hour of output. Medium: deploy when a couple hours of output are available. High: deploy only when you can get most of a day of output. Leave blank to use the type default (FLINsail arrays are typically Medium).",
              enum: ["low", "medium", "high"],
              enumNames: {
                low: "Low — deploy even for an hour of output",
                medium: "Medium — deploy for a couple hours of output",
                high: "High — deploy only for most of a day of output",
              },
            },
            hardwareEpochs: {
              type: "array",
              title: "Hardware Epochs",
              description:
                "Periods when this array was active with different capacity",
              items: {
                type: "object",
                properties: {
                  startDate: {
                    type: "string",
                    format: "date-time",
                    title: "Start Date",
                  },
                  endDate: {
                    type: "string",
                    format: "date-time",
                    title: "End Date",
                  },
                  capacityWp: {
                    type: "number",
                    title: "Capacity",
                    description: "Peak wattage for this period",
                    minimum: 1,
                  },
                },
                required: ["startDate", "capacityWp"],
              },
            },
            capacityWp: {
              type: "number",
              title: "Current Capacity",
              description: "Current peak wattage of the array",
              minimum: 1,
            },
            enabled: {
              type: "boolean",
              title: "Enabled",
              description: "Enable this array for prediction",
              default: true,
            },
          },
          required: ["id", "type", "capacityWp"],
        },
      },
      mechanicalGenerators: {
        type: "array",
        title: "Mechanical Generators",
        description: "Wind and hydro generators",
        items: {
          type: "object",
          title: "Generator",
          properties: {
            id: {
              type: "string",
              title: "Generator ID",
              description:
                "Unique identifier (e.g., 'wind-aft', 'hydro-shaft')",
              minLength: 1,
            },
            name: {
              type: "string",
              title: "Display Name",
              description: "Human-readable name for advisories",
              default: "",
            },
            type: {
              type: "string",
              title: "Generator Type",
              enum: ["wind", "hydro"],
            },
            deployable: {
              type: "boolean",
              title: "Deployable",
              description:
                "Generator can be deployed/retracted (hydrogenerators are typically deployable)",
              default: false,
            },
            deployableAtMoored: {
              type: "boolean",
              title: "Deployable at mooring",
              description:
                "Whether this wind generator can be deployed while moored (some vessels cannot due to proximity to dock or other boats). When false, the generator is predicted stowed at moored and only deployed at anchor.",
              default: true,
            },
            reluctance: {
              type: "string",
              title: "Reluctance to deploy",
              description:
                "How willing the crew is to deploy/stow this generator. Low: deploy even for an hour of output. Medium: deploy when a couple hours of output are available. High: deploy only when you can get most of a day of output. Leave blank to use the type default (hydro generators are typically Low; wind generators typically High).",
              enum: ["low", "medium", "high"],
              enumNames: {
                low: "Low — deploy even for an hour of output",
                medium: "Medium — deploy for a couple hours of output",
                high: "High — deploy only for most of a day of output",
              },
            },
            flipCooldownHours: {
              type: "number",
              title: "Flip cooldown (hours)",
              description:
                "How long after a deploy/stow recommendation the opposite recommendation is held (published as a delta but not notified) — the hysteresis band that stops a marginal wind generator from deploy/stow cycling on every lull. Leave blank to use the reluctance default (Low 1h, Medium 2h, High 8h).",
              minimum: 0,
              maximum: 48,
            },
            maxWindKnots: {
              type: "number",
              title: "Max Wind Speed",
              description:
                "Maximum safe wind speed (knots) - stow above this (wind generators only)",
              default: 30,
              minimum: 20,
              maximum: 60,
            },
            startupSpeedKnots: {
              type: "number",
              title: "Startup Wind Speed",
              description:
                "Minimum wind speed (knots) for the generator to produce power (wind generators only)",
              default: 5,
              minimum: 0,
            },
            minSpeedKnots: {
              type: "number",
              title: "Min Speed",
              description:
                "Minimum boat speed to start generating (knots) - hydro generators only",
              default: 3,
              minimum: 1,
              maximum: 10,
            },
            regulationSoC: {
              type: "number",
              title: "Regulation SoC",
              description:
                "Battery state of charge (0-1) at or above which this generator's charge regulator may throttle its output to zero - e.g. the Superwind regulator braking the turbine on a full battery. At or above it, zero output is not evidence the generator is stowed (the detected state is held instead). Leave blank on generators that never throttle.",
              minimum: 0.5,
              maximum: 1,
            },
            maxSpeedKnots: {
              type: "number",
              title: "Max Speed",
              description:
                "Maximum safe boat speed (knots) - stow above this (hydro generators only)",
              default: 12,
              minimum: 8,
              maximum: 20,
            },
            powerPath: {
              type: "string",
              title: "Power Path",
              description: "Signal K path for power output reading (watts)",
            },
            deployStatePath: {
              type: "string",
              title: "Deploy State Path",
              description:
                "Signal K path for current deploy/stow state (optional). Used to detect if change is needed.",
            },
            manufacturerCurve: {
              type: "string",
              title: "Power Curve",
              description:
                "Comma-separated pairs of speed (knots) and power (watts), e.g., '5,10,10,50,20,100'",
              pattern:
                "^\\s*\\d+(\\.\\d+)?\\s*,\\s*\\d+(\\.\\d+)?\\s*(,\\s*\\d+(\\.\\d+)?\\s*,\\s*\\d+(\\.\\d+)?\\s*)*$",
            },
            enabled: {
              type: "boolean",
              title: "Enabled",
              description: "Enable this generator for prediction",
              default: true,
            },
          },
          required: ["id", "type", "manufacturerCurve"],
        },
      },
      learning: {
        type: "object",
        title: "Learning Configuration",
        description: "Machine learning parameters for efficiency profiling",
        properties: {
          enabled: {
            type: "boolean",
            title: "Enable Learning",
            description:
              "Continuously update efficiency matrices from actual output",
            default: true,
          },
          saveIntervalMinutes: {
            type: "number",
            title: "Save Interval",
            description:
              "How often to save learning matrices to disk (minutes)",
            default: 120,
            minimum: 10,
            maximum: 1440,
          },
          minIntervalSeconds: {
            type: "number",
            title: "Minimum Learning Interval",
            description:
              "Minimum time between learning cycles (seconds). Solar power deltas arriving within the interval are accumulated into the running average",
            default: 60,
            minimum: 5,
            maximum: 3600,
          },
          averageWindowSeconds: {
            type: "number",
            title: "Power Averaging Window",
            description:
              "Running-average window for solar power values fed to learning (seconds)",
            default: 300,
            minimum: 60,
            maximum: 1800,
          },
          emaAlpha: {
            type: "number",
            title: "EMA Smoothing Factor",
            description:
              "Exponential moving average alpha (lower = slower learning, higher = faster adaptation)",
            default: 0.05,
            minimum: 0.01,
            maximum: 0.2,
          },
          defaultEfficiency: {
            type: "number",
            title: "Default Efficiency",
            description:
              "Starting efficiency for unlearned matrix bins (0.1-1.0)",
            default: 0.7,
            minimum: 0.1,
            maximum: 1.0,
          },
          maxSoc: {
            type: "number",
            title: "Maximum Learning SoC",
            description:
              "Learning drops samples at or above this state of charge, since the charge controller may be limiting output near full. Raise it for chemistries whose controllers stay in bulk nearly to full — e.g. 0.98 for a LiFePO4 bank — otherwise the best-learning hours of the season are discarded",
            default: 0.8,
            minimum: 0.5,
            maximum: 1.0,
          },
        },
      },
      weather: {
        type: "object",
        title: "Weather Configuration",
        description: "Weather data source preferences",
        properties: {
          preferredProvider: {
            type: "string",
            title: "Preferred Provider",
            description:
              "Signal K Weather plugin ID to use (fallback to Open-Meteo if unavailable)",
            default: "",
          },
          openMeteoEnabled: {
            type: "boolean",
            title: "Enable Open-Meteo",
            description: "Use Open-Meteo as direct NWP source when online",
            default: true,
          },
          useLogbook: {
            type: "boolean",
            title: "Use Logbook Fallback",
            description:
              "Use signalk-logbook entries for cloud cover when no forecast available",
            default: true,
          },
          forecastHours: {
            type: "number",
            title: "Forecast Horizon",
            description: "Hours to fetch and predict",
            default: 48,
            minimum: 24,
            maximum: 168,
          },
          forecastCacheHours: {
            type: "number",
            title: "Offline Forecast Reuse (hours)",
            description:
              "How long a tier-1/tier-2 forecast stays usable in memory before the FSM re-attempts a fetch. Cached forecast hours that are still in the future are always served while offline, regardless of this window. Offshore with Internet once a day, keep this at 24h.",
            default: 24,
            minimum: 1,
            maximum: 168,
          },
          meteredRefreshHours: {
            type: "number",
            title: "Metered Uplink Forecast Refresh (hours)",
            description:
              "While the uplink is metered (volume-billed: satellite, roaming LTE), the forecast normally comes only from the Signal K Weather provider. With a value of 1 or more, one direct Open-Meteo download (~3 kB) per this many hours is allowed when the provider yields nothing. 0 keeps the default behaviour of never downloading Open-Meteo on a metered link. One Open-Meteo request is ~2.6 kB plus TLS overhead; 6 or 12 suits a tighter data budget",
            default: 0,
            minimum: 0,
            maximum: 168,
          },
        },
      },
      recording: {
        type: "object",
        title: "Recording Configuration",
        description:
          "Store predictions and measured values for the timeline webapp",
        properties: {
          enabled: {
            type: "boolean",
            title: "Enable Recording",
            description:
              "Record prediction cycles and measured samples to disk",
            default: true,
          },
          retentionDays: {
            type: "number",
            title: "Retention Days",
            description: "Number of days to keep recordings before pruning",
            default: 90,
            minimum: 1,
            maximum: 365,
          },
        },
      },
      windProtection: {
        type: "object",
        title: "Wind Protection Factor",
        description:
          "Learn local wind shelter at anchor and marina: a place- and direction-local correction between measured and forecast wind, applied to FLINsail gust gates and wind generator predictions",
        properties: {
          enabled: {
            type: "boolean",
            title: "Enable Wind Protection Learning",
            description:
              "Learn a place-local wind correction factor while anchored or moored and apply it to wind-dependent predictions",
            default: true,
          },
          learnGusts: {
            type: "boolean",
            title: "Learn Gust Factor",
            description:
              "Learn a gust factor (per place, direction, and day/night) in addition to the speed factor",
            default: true,
          },
          emaAlpha: {
            type: "number",
            title: "EMA Smoothing Factor",
            description:
              "Exponential moving average alpha for factor learning (lower = slower learning)",
            default: 0.05,
            minimum: 0.01,
            maximum: 0.2,
          },
          minForecastWindKnots: {
            type: "number",
            title: "Minimum Forecast Wind",
            description:
              "Discard learning samples when forecast wind is below this (ratios are noise in calm conditions), in knots",
            default: 5,
            minimum: 2,
            maximum: 15,
          },
          dwellMinutes: {
            type: "number",
            title: "Dwell Time",
            description:
              "Minimum time settled in a place before learning starts (excludes arrival maneuvers), in minutes",
            default: 15,
            minimum: 1,
            maximum: 120,
          },
          cellSizeM: {
            type: "number",
            title: "Place Cell Size",
            description:
              "Size of the grid cell used as the place identity (approximate meters). Smaller = more precise but slower to converge",
            default: 500,
            minimum: 100,
            maximum: 2000,
          },
          maxPlaces: {
            type: "number",
            title: "Max Stored Places",
            description:
              "LRU cap on the number of places kept (favorite anchorages and the home marina converge quickly)",
            default: 100,
            minimum: 10,
            maximum: 1000,
          },
          anemometerHeightM: {
            type: "number",
            title: "Anemometer Height",
            description:
              "Anemometer height above waterline in meters (masthead). Leave 0 to read from design.airHeight",
            default: 0,
            minimum: 0,
            maximum: 60,
          },
          deviceHeightM: {
            type: "number",
            title: "Device Height",
            description:
              "Height of solar panels / wind generator above waterline, in meters. Corrected wind is translated down to this height before hitting gust gates and the wind gen curve",
            default: 5,
            minimum: 1,
            maximum: 30,
          },
          roughnessLength: {
            type: "number",
            title: "Roughness Length (z₀)",
            description:
              "Log wind-profile roughness length in meters (0.0002 open water, 0.1 rough coast). Not observable per spot in v1",
            default: 0.0002,
            minimum: 0.00001,
            maximum: 1,
          },
          crossBinGustFallback: {
            type: "boolean",
            title: "Cross Day/Night Gust Fallback",
            description:
              "When a gust bin is unlearned, borrow from the same sector's other day/night bin (clamped to ≤ 1.0 so a borrowed daytime factor only ever reduces a night forecast, never inflates one). Off by default: katabatic night gusts can exceed 1.0 at places whose daytime gust factor is well below 1.0, so cross-bin borrowing can under-state real night risk",
            default: false,
          },
        },
      },
      loadProfile: {
        type: "object",
        title: "Load Profile Configuration",
        description: "Learn sun-phase-based load patterns",
        properties: {
          enabled: {
            type: "boolean",
            title: "Enable Load Profile Learning",
            description:
              "Learn sun-phase-based load patterns instead of using flat averages",
            default: true,
          },
          alpha: {
            type: "number",
            title: "EMA Alpha",
            description:
              "Exponential moving average smoothing factor (lower = slower learning)",
            default: 0.05,
            minimum: 0.01,
            maximum: 0.2,
          },
          minDaysPerBin: {
            type: "number",
            title: "Minimum Days per Bin",
            description:
              "Minimum number of distinct days a bin needs samples from before it's used for prediction",
            default: 3,
            minimum: 1,
            maximum: 10,
          },
          outlierFactor: {
            type: "number",
            title: "Spike Gate Factor",
            description:
              "Samples above this factor × bin EMA are dropped as outliers",
            default: 3,
            minimum: 2,
            maximum: 10,
          },
        },
      },
      surplus: {
        type: "object",
        title: "Surplus Energy Alerting",
        description:
          "Notify when the battery is forecast full while yield continues, so the charge controller would curtail energy that could run opportunistic loads (watermaker, ice maker). Includes the motoring side-effect case (arriving by motor at midday with hours of sun left)",
        properties: {
          enabled: {
            type: "boolean",
            title: "Enable Surplus Alerting",
            description:
              "Publish a surplus-energy opportunity notification and Signal K value when the battery is forecast full with yield to spare",
            default: true,
          },
          fullThreshold: {
            type: "number",
            title: "Full Threshold",
            description:
              "SoC at which the bank is considered full (absorption/full), 0-1",
            default: 0.95,
            minimum: 0.8,
            maximum: 1,
          },
          minSurplusWh: {
            type: "number",
            title: "Minimum Surplus (Wh)",
            description:
              "Minimum wasted-potential energy required to trigger an alert. Below this the surplus is too small to act on",
            default: 300,
            minimum: 0,
          },
          maxLeadHours: {
            type: "number",
            title: "Max Lead Time (hours)",
            description:
              "Only alert for surplus windows starting within this many hours. Beyond that, forecast uncertainty makes the alert noise",
            default: 36,
            minimum: 24,
            maximum: 48,
          },
          opportunisticLoads: {
            type: "array",
            title: "Opportunistic Loads",
            description:
              "Loads that can usefully consume surplus energy. Shown as suggestions in the alert message. Advisory-only — no load switching",
            items: {
              type: "object",
              properties: {
                name: {
                  type: "string",
                  title: "Name",
                  description: "e.g. Watermaker, Ice maker, Starlink",
                  default: "Watermaker",
                },
                watts: {
                  type: "number",
                  title: "Typical Power (W)",
                  description:
                    "Typical draw when running, used to estimate how long the surplus could run it",
                  default: 150,
                  minimum: 1,
                },
                statePath: {
                  type: "string",
                  title: "State Path (optional)",
                  description:
                    "Signal K path indicating whether this load is already running. A boolean true (digital switching) or a string matching onValues means running; the load is then not suggested as a surplus use since it is already consuming power. Leave blank for loads that aren't instrumented",
                  default: "",
                },
                onValues: {
                  type: "string",
                  title: "On Values (optional)",
                  description:
                    "Comma-separated values at statePath that mean the load is running, e.g. 'online,started,on'. Defaults to 'started,on,online,running,active'",
                  default: "started,on,online,running,active",
                },
              },
              required: ["name", "watts"],
            },
          },
        },
      },
      notification: {
        type: "object",
        title: "Notification Urgency",
        description:
          "Multi-level notification urgency. Maps deploy/stow and battery advisories to Signal K notification states (alert/warn/alarm) and methods (visual/sound) based on intensity, time-to-action, event duration, and how confident we are about the detected deployment state. The urgency ladder (info→low→medium→high) is designed to prevent ever reaching alarm, which is reserved for vessel-safety-compromised situations (e.g. battery about to cut off nav lights/AIS/VHF)",
        properties: {
          urgency: {
            type: "object",
            title: "Urgency Tuning",
            description:
              "Override the urgency calculation knobs. Defaults are sensible for most vessels; leave a field blank to keep its default",
            properties: {
              weights: {
                type: "object",
                title: "Score Weights",
                properties: {
                  intensity: {
                    type: "number",
                    title: "Intensity weight",
                    default: 0.4,
                    minimum: 0,
                    maximum: 1,
                  },
                  time: {
                    type: "number",
                    title: "Time-to-action weight",
                    default: 0.6,
                    minimum: 0,
                    maximum: 1,
                  },
                },
              },
              thresholds: {
                type: "object",
                title: "Urgency Thresholds",
                description: "Score boundaries mapping to each urgency level",
                properties: {
                  normal: {
                    type: "number",
                    default: 0.1,
                    minimum: 0,
                    maximum: 1,
                  },
                  info: {
                    type: "number",
                    default: 0.3,
                    minimum: 0,
                    maximum: 1,
                  },
                  low: { type: "number", default: 0.5, minimum: 0, maximum: 1 },
                  medium: {
                    type: "number",
                    default: 0.7,
                    minimum: 0,
                    maximum: 1,
                  },
                  high: {
                    type: "number",
                    default: 0.85,
                    minimum: 0,
                    maximum: 1,
                  },
                },
              },
              batterySoCTiers: {
                type: "object",
                title: "Battery SoC Tiers",
                description:
                  "SoC fractions (0-1) at which each urgency level kicks in for engine/battery advisories",
                properties: {
                  alarm: {
                    type: "number",
                    default: 0.1,
                    minimum: 0,
                    maximum: 1,
                  },
                  high: {
                    type: "number",
                    default: 0.2,
                    minimum: 0,
                    maximum: 1,
                  },
                  medium: {
                    type: "number",
                    default: 0.35,
                    minimum: 0,
                    maximum: 1,
                  },
                  low: { type: "number", default: 0.5, minimum: 0, maximum: 1 },
                  info: {
                    type: "number",
                    default: 0.65,
                    minimum: 0,
                    maximum: 1,
                  },
                },
              },
              minGoodOutputHoursByType: {
                type: "object",
                title: "Per-Deployable Reluctance (minimum good-output hours)",
                description:
                  "Default minimum good-output hours to justify deploying each deployable type — the reluctance gate. A short forecast window caps a deploy suggestion at Low (visual, no sound). Hydro is Low (1h), FLINsail is Medium (2h), wind generators are High (8h). A per-device reluctance pulldown overrides these.",
                properties: {
                  hydro: {
                    type: "number",
                    default: 1,
                    minimum: 0.25,
                    maximum: 24,
                    title: "Hydro — hours",
                  },
                  "solar-deployable": {
                    type: "number",
                    default: 2,
                    minimum: 0.25,
                    maximum: 24,
                    title: "FLINsail — hours",
                  },
                  wind: {
                    type: "number",
                    default: 8,
                    minimum: 0.25,
                    maximum: 24,
                    title: "Wind — hours",
                  },
                },
              },
            },
          },
        },
      },
    },
    required: ["battery", "solarArrays"],
  };
}

/**
 * Parses a manufacturer curve string into an array of points.
 *
 * @param {string} curveStr - Comma-separated pairs: "5,10,10,50,20,100"
 * @returns {Array<{speed: number, watts: number}>} Array of curve points
 */
function parseManufacturerCurve(curveStr) {
  if (!curveStr) {
    return [];
  }

  const parts = curveStr.split(",").map((s) => parseFloat(s.trim()));

  if (parts.length === 0 || parts.some((p) => isNaN(p))) {
    return [];
  }

  const curve = [];
  for (let i = 0; i < parts.length; i += 2) {
    if (i + 1 < parts.length) {
      curve.push({
        speed: parts[i],
        watts: parts[i + 1],
      });
    }
  }

  return curve.sort((a, b) => a.speed - b.speed);
}

/**
 * Gets the active capacity for a solar array based on hardware epochs.
 *
 * @param {object} array - Solar array configuration
 * @param {number[]} array.hardwareEpochs - Hardware epoch configurations
 * @param {number} array.capacityWp - Default current capacity
 * @returns {number} Active capacity in peak watts
 */
function getActiveCapacity(array) {
  if (!array.hardwareEpochs || array.hardwareEpochs.length === 0) {
    return array.capacityWp;
  }

  const now = new Date();

  for (const epoch of array.hardwareEpochs) {
    const start = new Date(epoch.startDate);
    const end = epoch.endDate
      ? new Date(epoch.endDate)
      : new Date("2099-12-31");

    if (now >= start && now <= end) {
      return epoch.capacityWp;
    }
  }

  return array.capacityWp;
}

/**
 * Gets the display name for an array or generator.
 *
 * @param {object} config - Array or generator configuration
 * @param {string} config.id - ID
 * @param {string} config.name - Display name
 * @returns {string} Display name
 */
function getDisplayName(config) {
  return config.name || config.id;
}

/**
 * Validates plugin configuration for common issues.
 * Warns about duplicate power paths and controller mode paths.
 *
 * @param {object} config - Plugin configuration
 * @returns {{valid: boolean, warnings: string[]}} Validation result
 */
function validateConfig(config) {
  const warnings = [];
  const powerPaths = new Map(); // path -> owner ID
  const controllerModePaths = new Map(); // path -> owner ID

  // Check solar arrays for duplicate power paths
  if (config.solarArrays) {
    for (const array of config.solarArrays) {
      // Skip disabled arrays
      if (array.enabled === false) {
        continue;
      }

      if (array.powerPath) {
        const ownerId = powerPaths.get(array.powerPath);
        if (ownerId) {
          warnings.push(
            "Duplicate power path: " +
              array.powerPath +
              " (already used by " +
              ownerId +
              ")",
          );
        }
        powerPaths.set(array.powerPath, array.id);
      }

      if (array.controllerModePath) {
        const ownerId = controllerModePaths.get(array.controllerModePath);
        if (ownerId) {
          warnings.push(
            "Duplicate controller mode path: " +
              array.controllerModePath +
              " (already used by " +
              ownerId +
              ")",
          );
        }
        controllerModePaths.set(array.controllerModePath, array.id);
      }
    }
  }

  // Check mechanical generators for duplicate power paths
  if (config.mechanicalGenerators) {
    for (const gen of config.mechanicalGenerators) {
      // Skip disabled generators
      if (gen.enabled === false) {
        continue;
      }

      if (gen.powerPath) {
        const ownerId = powerPaths.get(gen.powerPath);
        if (ownerId) {
          warnings.push(
            "Generator shares power path: " +
              gen.powerPath +
              " (already used by " +
              ownerId +
              ")",
          );
        }
        powerPaths.set(gen.powerPath, gen.id);
      }
    }
  }

  return {
    valid: true,
    warnings,
  };
}

module.exports = {
  buildPluginSchema,
  parseManufacturerCurve,
  getActiveCapacity,
  getDisplayName,
  validateConfig,
  DEFAULT_AC_POWER_PATHS,
  getAcPowerPaths,
  DEFAULT_HOUSE_LOAD_PATHS,
  getHouseLoadPaths,
};
