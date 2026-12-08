// The whole-project documents: docs/spec.md and docs/roadmap.md (shapes fixed by templates/spec.md and
// templates/roadmap.md), their lint, and the approval of the spec (.darkforge/approval.json).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic.mjs";
import { section, tableRows } from "./dashboard.mjs";

export const SPEC_PATH = "docs/spec.md";
export const ROADMAP_PATH = "docs/roadmap.md";
export const APPROVAL_PATH = ".darkforge/approval.json";
const CONFIG_PATH = ".darkforge/config.json";

const read = (root, rel) => {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }
};

/** Parts of a cell or field; "-", "none" and empty mean no value. */
const list = (value, sep) =>
  String(value ?? "")
    .split(sep)
    .map((s) => s.trim())
    .filter((s) => s && s !== "-" && s.toLowerCase() !== "none");
const digits = (v) => (/^\d[\d_,]*$/.test(v) ? Number(v.replace(/[_,]/g, "")) : null);
const yesNo = (v) => ({ yes: true, no: false })[v.toLowerCase()] ?? null;

const RIGHTS = [
  { key: "push", label: "Push and pull requests", allowed: "yes, no", parse: yesNo },
  { key: "autoMerge", label: "Auto-merge", allowed: "yes, no", parse: yesNo },
  { key: "budget", label: "Project token budget", allowed: "a number of tokens, 0 for no limit", parse: digits },
  { key: "spikes", label: "Spikes during the run", allowed: "ask, auto", parse: (v) => ["ask", "auto"].find((x) => x === v.toLowerCase()) ?? null },
  { key: "never", label: "Never decide alone", allowed: "a comma-separated list, or none", parse: (v) => (v ? list(v, ",") : null) },
];

/** A permission is read only from exactly one line with an allowed value; anything else is an error, never a guess. */
function parseRights(lines) {
  const rights = {};
  const rightsErrors = [];
  const items = lines.map((l) => l.match(/^\s*[-*]\s+([^:]+?)\s*:(.*)$/)).filter(Boolean);
  for (const { key, label, allowed, parse } of RIGHTS) {
    const values = items.filter((m) => m[1].toLowerCase() === label.toLowerCase()).map((m) => m[2].trim());
    rights[key] = values.length === 1 ? parse(values[0]) : null;
    if (rights[key] === null) rightsErrors.push(`Decision rights: "${label}" is missing or not readable (${allowed})`);
  }
  rights.never ??= [];
  return { rights, rightsErrors };
}

/** docs/spec.md: requirements with their checks, out-of-scope ids, decision rights. */
export function parseSpec(text) {
  // "\|" is a pipe inside a cell (a command such as "npm test \| grep ok"): hide it from the table split.
  const rows = tableRows(section(text, "## Requirements").map((l) => l.replaceAll("\\|", "\0")));
  const cell = (r, name) => (r[name] ?? "").replaceAll("\0", "|");
  const requirements = rows.map((r) => ({
    id: cell(r, "id"),
    text: cell(r, "requirement"),
    auto: list(cell(r, "auto checks"), ";"),
    manual: list(cell(r, "manual checks"), ";"),
  }));
  const outOfScope = section(text, "## Out of scope").map((l) => l.match(/^\s*[-*]\s+(R\d+)\b/)?.[1]).filter(Boolean);
  return { requirements, outOfScope, ...parseRights(section(text, "## Decision rights")) };
}

/** docs/roadmap.md: its phases in file order. */
export function parseRoadmap(text) {
  const phases = [];
  let phase = null;
  let inAcceptance = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,2} /.test(line)) {
      const m = line.match(/^## Phase (\d+):\s*(.*?)\s*$/);
      phase = m ? { n: Number(m[1]), name: m[2], scope: [], depends: [], dependsRaw: [], blockedBy: [], estimate: null, acceptance: [] } : null;
      if (phase) phases.push(phase);
      inAcceptance = false;
      continue;
    }
    if (!phase || !line.trim()) continue;
    const item = line.match(/^\s*[-*]\s+(.*?)\s*$/);
    if (inAcceptance && item) {
      phase.acceptance.push(item[1]);
      continue;
    }
    const field = line.match(/^([A-Za-z ]+):\s*(.*?)\s*$/);
    inAcceptance = field?.[1] === "Acceptance";
    if (field?.[1] === "Scope") phase.scope = list(field[2], /[,\s]+/);
    if (field?.[1] === "Blocked by") phase.blockedBy = list(field[2], ",");
    if (field?.[1] === "Estimate") phase.estimate = digits(field[2]);
    if (field?.[1] === "Depends") {
      phase.dependsRaw = list(field[2], ",");
      phase.depends = phase.dependsRaw.map(phaseNumber).filter((n) => n !== null);
    }
  }
  return phases;
}

/** "2", "Phase 2" or "P2" -> 2; anything else -> null. */
function phaseNumber(token) {
  const m = token.match(/^(?:phase\s*|p)?(\d+)$/i);
  return m ? Number(m[1]) : null;
}

/** Both documents parsed, or null when either is missing. */
export function readProject(root) {
  const spec = read(root, SPEC_PATH);
  const roadmap = read(root, ROADMAP_PATH);
  return spec === null || roadmap === null ? null : { spec: parseSpec(spec), roadmap: parseRoadmap(roadmap) };
}

/** Problems that make the spec and the roadmap disagree with each other or with themselves. */
export function lintProjectText(specText, roadmapText) {
  return lintParsed(parseSpec(specText), parseRoadmap(roadmapText));
}

/** The same for a project; [] when it has no spec or no roadmap. */
export function lintProject(root) {
  const p = readProject(root);
  return p ? lintParsed(p.spec, p.roadmap) : [];
}

function lintParsed(spec, roadmap) {
  const problems = [];
  const out = new Set(spec.outOfScope);
  const defined = new Set();
  if (!spec.requirements.length) problems.push(`${SPEC_PATH}: no requirement found in the table under "## Requirements"`);
  for (const r of spec.requirements) {
    if (defined.has(r.id)) {
      problems.push(`${SPEC_PATH}: requirement ${r.id} is listed twice`);
      continue;
    }
    defined.add(r.id);
    if (!/^R\d+$/.test(r.id)) problems.push(`${SPEC_PATH}: requirement id "${r.id}" is not R<number>`);
    if (!r.auto.length && !out.has(r.id)) {
      problems.push(`${SPEC_PATH}: requirement ${r.id} has no auto acceptance check; every requirement needs at least one test or command`);
    }
  }

  const numbers = new Set();
  const placed = new Map(); // requirement id -> phase number
  for (const p of roadmap) {
    if (numbers.has(p.n)) problems.push(`${ROADMAP_PATH}: phase ${p.n} is defined twice`);
    numbers.add(p.n);
    for (const id of new Set(p.scope)) {
      if (placed.has(id)) problems.push(`${ROADMAP_PATH}: requirement ${id} is in phase ${placed.get(id)} and phase ${p.n}; a requirement belongs to one phase`);
      else placed.set(id, p.n);
      if (out.has(id)) problems.push(`${ROADMAP_PATH}: requirement ${id} is in phase ${p.n} and under "Out of scope" in ${SPEC_PATH}`);
      else if (!defined.has(id)) problems.push(`${ROADMAP_PATH}: phase ${p.n} scope names ${id}, which ${SPEC_PATH} does not define`);
    }
  }
  for (const id of defined) {
    if (!placed.has(id) && !out.has(id)) problems.push(`${ROADMAP_PATH}: requirement ${id} is in no phase and not under "Out of scope" in ${SPEC_PATH}`);
  }

  for (const p of roadmap) {
    for (const token of p.dependsRaw) {
      const n = phaseNumber(token);
      if (n === null || n === p.n || !numbers.has(n)) problems.push(`${ROADMAP_PATH}: phase ${p.n} depends on "${token}", which is not a phase of this roadmap`);
    }
  }
  for (const cycle of cycles(roadmap)) problems.push(`${ROADMAP_PATH}: phases ${cycle.join(" -> ")} depend on each other`);
  return problems;
}

/** Dependency cycles, each starting (and ending) at its lowest phase number; at most one per lowest phase. */
function cycles(roadmap) {
  const deps = new Map(roadmap.map((p) => [p.n, p.depends.filter((d) => d !== p.n)]));
  const found = [];
  for (const start of [...deps.keys()].sort((a, b) => a - b)) {
    const seen = new Set();
    const walk = (n, trail) => {
      for (const d of deps.get(n) ?? []) {
        if (d === start) return [...trail, d];
        if (d < start || seen.has(d)) continue;
        seen.add(d);
        const hit = walk(d, [...trail, d]);
        if (hit) return hit;
      }
      return null;
    };
    const hit = walk(start, [start]);
    if (hit) found.push(hit);
  }
  return found;
}

/** SHA-256 of the text with CRLF as LF, so a Windows and a Unix checkout of one file hash the same. */
export function specHash(text) {
  return crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isApproval = (a) =>
  isObject(a) &&
  typeof a.id === "string" &&
  typeof a.approvedAt === "string" &&
  isObject(a.files) &&
  typeof a.files[SPEC_PATH] === "string" &&
  Array.isArray(a.changes);

/** The recorded approval, or null when there is none or the file is damaged. */
export function readApproval(root) {
  try {
    const a = JSON.parse(read(root, APPROVAL_PATH));
    return isApproval(a) ? a : null;
  } catch {
    return null;
  }
}

/** "changed" when a locked file no longer has the approved content (or is gone). */
export function approvalStatus(root) {
  const approval = readApproval(root);
  if (!approval) return { state: "none", approval: null, changed: [] };
  const changed = Object.keys(approval.files).filter((f) => {
    const text = read(root, f);
    return text === null || specHash(text) !== approval.files[f];
  });
  return { state: changed.length ? "changed" : "valid", approval, changed };
}

/** Record the spec as it is now under the next approval id. */
export function writeApproval(root, now = new Date()) {
  const last = readApproval(root);
  const approval = {
    id: `A${Number(last?.id.match(/^A(\d+)$/)?.[1] ?? 0) + 1}`,
    approvedAt: now.toISOString(),
    files: { [SPEC_PATH]: specHash(fs.readFileSync(path.join(root, SPEC_PATH), "utf8").replace(/^\uFEFF/, "")) },
    changes: last?.changes ?? [],
  };
  writeFileAtomic(path.join(root, APPROVAL_PATH), JSON.stringify(approval, null, 2) + "\n");
  return approval;
}

/** The config fields the spec's decision rights set. */
export function rightsToConfig(rights) {
  return {
    run: { allowPush: rights.push, projectBudgetTokens: rights.budget, spikes: rights.spikes },
    git: { autoMerge: rights.autoMerge },
  };
}

/** Write those fields into .darkforge/config.json; every other field and the key order stay. */
export function applyRights(root, rights) {
  const config = JSON.parse(read(root, CONFIG_PATH));
  for (const [group, values] of Object.entries(rightsToConfig(rights))) config[group] = { ...config[group], ...values };
  writeFileAtomic(path.join(root, CONFIG_PATH), JSON.stringify(config, null, 2) + "\n");
}
