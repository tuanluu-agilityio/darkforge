import fs from "node:fs";
import path from "node:path";

/** Effort levels for claude --effort and the Agent tool, lowest first. */
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

export const DEFAULT_CONFIG = {
  schemaVersion: 1,
  project: { name: "", ownerLanguage: "en" },
  gate: { command: { windows: "", unix: "" }, successMarker: "ALL CHECKS PASSED", quiet: true },
  constraintsPath: "docs/plans/constraints.md",
  riskAreas: [],
  routing: {
    low: { implementer: { agent: "builder", model: "sonnet", effort: "medium" }, reviewer: { agent: "reviewer", model: "sonnet", effort: "medium" } },
    medium: { implementer: { agent: "builder", model: "sonnet", effort: "medium" }, reviewer: { agent: "reviewer", model: "opus", effort: "high" } },
    high: { implementer: { agent: "specialist", model: "sonnet", effort: "high" }, reviewer: { agent: "security-reviewer", model: "opus", effort: "high" } },
  },
  models: {
    tiers: ["haiku", "sonnet", "opus", "fable"],
    banned: [],
    requireExplicit: "darkforge",
    floors: { specialist: "sonnet", "security-reviewer": "sonnet" },
  },
  escalation: { raiseAfterFixRounds: 2, askOwnerAfterFixRounds: 4 },
  git: { baseBranch: "main", remote: "origin", prFlow: true, requiredChecks: [], mergeMethod: "merge", autoMerge: false },
  superpowers: "auto",
  run: {
    autonomy: "decide-safe",
    budgetTokens: 0,
    projectBudgetTokens: 0,
    spikes: "ask",
    chiefModel: "",
    waitOnLimit: true,
    mergeWaitMinutes: 60,
    maxPhaseReviews: 3,
    sessionTimeoutMinutes: 45,
    stallWarnMinutes: 10,
    allowPush: false,
    allowWeb: false,
    denyRead: [],
    keepPlugins: ["darkforge"],
    sessionMaxUsd: 0,
    pluginDir: "",
    claudeCommand: "claude",
    maxRestarts: 5,
    restartDelaySeconds: 45,
    minFreeMb: 500,
  },
  dashboard: { address: "" },
};

const ENUMS = {
  "models.requireExplicit": ["darkforge", "all", "off"],
  "git.mergeMethod": ["merge", "squash", "rebase"],
  superpowers: ["auto", "off"],
  "run.autonomy": ["decide-safe", "ask"],
  "run.spikes": ["ask", "auto"],
};
const RISKS = ["low", "medium", "high"];
const ROLES = ["implementer", "reviewer"];
for (const risk of RISKS) for (const role of ROLES) ENUMS[`routing.${risk}.${role}.effort`] = EFFORTS;

/**
 * The routing defaults of 0.11.0, which had no effort. init writes the whole config, so a project made then has these
 * entries spelled out; an entry still equal to one of them gains the new default effort, any other gets none.
 */
const OLD_ROUTING = {
  low: { implementer: ["builder", "sonnet"], reviewer: ["reviewer", "sonnet"] },
  medium: { implementer: ["builder", "sonnet"], reviewer: ["reviewer", "opus"] },
  high: { implementer: ["specialist", "sonnet"], reviewer: ["security-reviewer", "opus"] },
};
/**
 * askOwnerAfterFixRounds of 0.11.0: read as the new default, since effort now takes a round before the model raise;
 * only in a config that names no effort (one written by 0.11.0).
 */
const OLD_ASK_OWNER = 3;
const NULLABLE = new Set(["git.remote"]);
const STRING_ARRAYS = ["models.tiers", "models.banned", "riskAreas", "git.requiredChecks", "run.denyRead", "run.keepPlugins"];
const STRING_MAPS = ["models.floors"];
const ADDRESS_MAX = 24;
// JSON.parse makes "__proto__" an own key; copying it with plain assignment would set the prototype.
const SKIP_KEYS = new Set(["__proto__"]);

const kind = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
const isObj = (v) => kind(v) === "object";
const clone = (v) => structuredClone(v);

function merge(defaults, file, prefix, errors) {
  const out = {};
  for (const key of Object.keys(defaults)) {
    const p = prefix ? `${prefix}.${key}` : key;
    const d = defaults[key];
    if (!Object.hasOwn(file, key)) {
      out[key] = clone(d);
      continue;
    }
    const f = file[key];
    if (ENUMS[p]) {
      if (!ENUMS[p].includes(f)) errors.push(`${p} must be one of ${ENUMS[p].map((x) => JSON.stringify(x)).join(", ")}`);
      out[key] = clone(f);
    } else if (NULLABLE.has(p) && (f === null || typeof f === "string")) {
      out[key] = f;
    } else if (kind(f) !== kind(d)) {
      errors.push(`${p} must be ${NULLABLE.has(p) ? "a string or null" : "of type " + kind(d)} (got ${kind(f)})`);
      out[key] = clone(d);
    } else if (isObj(d)) {
      out[key] = merge(d, f, p, errors);
      for (const extra of Object.keys(f)) if (!Object.hasOwn(d, extra) && !SKIP_KEYS.has(extra)) out[key][extra] = clone(f[extra]);
    } else {
      out[key] = clone(f);
    }
  }
  return out;
}

export function findProjectRoot(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".darkforge", "config.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function loadConfig(root) {
  const file = path.join(root, ".darkforge", "config.json");
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (e) {
    return { ok: false, error: `cannot read ${file}: ${e.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    return { ok: false, error: `invalid JSON in ${file}: ${e.message}` };
  }
  if (!isObj(parsed)) return { ok: false, error: `${file} must contain a JSON object` };
  return validateConfig(parsed);
}

const at = (obj, dotted) => dotted.split(".").reduce((o, k) => (isObj(o) && Object.hasOwn(o, k) ? o[k] : undefined), obj);

/** Elements of string lists and values of string maps must be strings (the merge checks only the container type). */
function checkElements(config, errors) {
  for (const p of STRING_ARRAYS) {
    const v = at(config, p);
    if (Array.isArray(v)) v.forEach((x, i) => typeof x !== "string" && errors.push(`${p}[${i}] must be a string (got ${kind(x)})`));
  }
  for (const p of STRING_MAPS) {
    const v = at(config, p);
    if (isObj(v)) for (const [k, x] of Object.entries(v)) if (typeof x !== "string") errors.push(`${p}.${k} must be a string (got ${kind(x)})`);
  }
}

/** dashboard.address greets the owner on the dashboard: at most ADDRESS_MAX characters, no control characters. */
function checkAddress(config, errors) {
  const v = at(config, "dashboard.address");
  if (typeof v !== "string") return;
  if (v.length > ADDRESS_MAX) errors.push(`dashboard.address must be at most ${ADDRESS_MAX} characters (got ${v.length})`);
  else if (/\p{Cc}/u.test(v)) errors.push("dashboard.address must not contain control characters");
}

/**
 * The effort an override's routing entry should get when it names none: the new default when it equals the 0.11.0
 * default for its risk, else undefined (the model's default). For init, whose base already carries default efforts.
 */
export function legacyEffort(risk, role, entry) {
  const old = OLD_ROUTING[risk]?.[role];
  if (!old || !isObj(entry)) return undefined;
  return entry.agent === old[0] && entry.model === old[1] ? DEFAULT_CONFIG.routing[risk][role].effort : undefined;
}

/** Bring a config written by 0.11.0 to the new defaults; leave what its owner chose alone. */
function migrateLegacy(parsed, config) {
  for (const risk of RISKS) {
    for (const role of ROLES) {
      const own = at(parsed, `routing.${risk}.${role}`);
      const entry = config.routing?.[risk]?.[role];
      if (!isObj(own) || !isObj(entry) || Object.hasOwn(own, "effort")) continue;
      const [agent, model] = OLD_ROUTING[risk][role];
      if (entry.agent !== agent || entry.model !== model) delete entry.effort;
    }
  }
  // A config that names an effort anywhere was written for this version: its 3 is the owner's choice.
  const namesEffort = RISKS.some((risk) => ROLES.some((role) => Object.hasOwn(at(parsed, `routing.${risk}.${role}`) ?? {}, "effort")));
  if (!namesEffort && at(parsed, "escalation.askOwnerAfterFixRounds") === OLD_ASK_OWNER) config.escalation.askOwnerAfterFixRounds = DEFAULT_CONFIG.escalation.askOwnerAfterFixRounds;
}

/** Validate a parsed config object. Returns { ok, config } or { ok: false, error }. */
export function validateConfig(parsed) {
  if (!isObj(parsed)) return { ok: false, error: "config must be a JSON object" };
  if (parsed.schemaVersion !== 1) {
    return { ok: false, error: `unsupported schemaVersion ${JSON.stringify(parsed.schemaVersion)} (expected 1)` };
  }
  const errors = [];
  const config = merge(DEFAULT_CONFIG, parsed, "", errors);
  for (const extra of Object.keys(parsed)) if (!Object.hasOwn(DEFAULT_CONFIG, extra) && !SKIP_KEYS.has(extra)) config[extra] = clone(parsed[extra]);
  checkElements(config, errors);
  checkAddress(config, errors);
  migrateLegacy(parsed, config);
  if (errors.length) return { ok: false, error: `invalid config: ${errors.join("; ")}` };
  return { ok: true, config };
}
