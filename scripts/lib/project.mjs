// The whole-project documents: docs/spec.md and docs/roadmap.md (shapes fixed by templates/spec.md and
// templates/roadmap.md), their lint, and the approval of the spec (.darkforge/approval.json).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic.mjs";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { section, tableRows } from "./dashboard.mjs";
import { run } from "./exec.mjs";
import { finishTask } from "./flow.mjs";
import { DIRTY_PATHSPEC } from "./gate.mjs";
import { setSection } from "./runmemory.mjs";
import { startTask } from "./task.mjs";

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
  const items = lines.map((l, i) => {
    const m = l.match(/^\s*[-*]\s+([^:]+?)\s*:(.*)$/);
    // A list that wraps to the next line, or ends in a comma, would be read as its first part only.
    const next = lines[i + 1] ?? "";
    return m && { 1: m[1], 2: m[2], wrapped: /,\s*$/.test(m[2]) || (/^\s+\S/.test(next) && !/^\s*[-*]\s/.test(next)) };
  }).filter(Boolean);
  for (const { key, label, allowed, parse } of RIGHTS) {
    const matching = items.filter((m) => m[1].toLowerCase() === label.toLowerCase());
    const values = matching.map((m) => m[2].trim());
    rights[key] = values.length === 1 && !(key === "never" && matching.some((m) => m.wrapped)) ? parse(values[0]) : null;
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

/** docs/roadmap.md: its phases in file order. `dependsRaw` is null without exactly one `Depends:` line that has a value. */
export function parseRoadmap(text) {
  const phases = [];
  let phase = null;
  let inAcceptance = false;
  let dependsLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (/^#{1,2} /.test(line)) {
      const m = line.match(/^## Phase (\d+):\s*(.*?)\s*$/);
      phase = m ? { n: Number(m[1]), name: m[2], scope: [], depends: [], dependsRaw: null, blockedBy: [], estimate: null, acceptance: [] } : null;
      if (phase) phases.push(phase);
      inAcceptance = false;
      dependsLines = 0;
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
      phase.dependsRaw = ++dependsLines === 1 && field[2] ? list(field[2], ",") : null;
      phase.depends = (phase.dependsRaw ?? []).map(phaseNumber).filter((n) => n !== null);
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

const squash = (s) => s.replace(/\s+/g, " ").trim();
const sameSet = (a, b) => {
  const [x, y] = [new Set(a), new Set(b)];
  return x.size === y.size && [...x].every((v) => y.has(v));
};

/**
 * What a rewritten roadmap may not do (spec 5.2): the lint problems of the new one, a change of the Scope of a phase
 * that is planned or built, a phase number used before, and a dropped acceptance check. `planned` holds the numbers
 * of the phases that have a plan file; those count as used even when the old roadmap no longer lists them. A question
 * in `open` (ids) that blocked a phase goes on blocking every requirement of that phase, wherever it is placed now. A phase in
 * `waiting` ([{ n, id }]: the open question `id` set phase n aside) keeps its Scope and stays.
 */
export function restructureProblems(oldRoadmap, newRoadmap, spec, planned, open = [], waiting = []) {
  const problems = lintProjectText(spec, newRoadmap);
  const before = parseRoadmap(oldRoadmap);
  const after = parseRoadmap(newRoadmap);
  const oldNumbers = new Set(before.map((p) => p.n));

  const scopeChanged = (n) => {
    const old = before.find((p) => p.n === n);
    const now = after.filter((p) => p.n === n);
    return old && (now.length !== 1 || !sameSet(old.scope, now[0].scope));
  };
  for (const n of [...new Set(planned)].sort((a, b) => a - b)) {
    if (scopeChanged(n)) problems.push(`phase ${n} is planned or built; its Scope may not change`);
  }
  for (const { n, id } of waiting) if (scopeChanged(n)) problems.push(`phase ${n} waits on ${id}; its Scope may not change`);

  const top = Math.max(0, ...oldNumbers, ...planned);
  for (const p of after) {
    if (!oldNumbers.has(p.n) && p.n <= top) problems.push(`phase number ${p.n} was used before; a new phase takes the next free number`);
  }

  const blocks = (p) => p.blockedBy.join(" ").match(/\bQ-\d+\b/g) ?? [];
  const unblocked = new Set();
  for (const old of before) {
    for (const q of blocks(old).filter((id) => open.includes(id))) {
      for (const p of after) {
        if (p.scope.some((r) => old.scope.includes(r)) && !blocks(p).includes(q)) unblocked.add(`phase ${p.n} must stay blocked by ${q}`);
      }
    }
  }
  problems.push(...unblocked);

  const kept = new Set(after.flatMap((p) => p.acceptance.map(squash)));
  const shown = new Set();
  for (const check of before.flatMap((p) => p.acceptance)) {
    if (kept.has(squash(check)) || shown.has(squash(check))) continue;
    shown.add(squash(check));
    problems.push(`acceptance check "${check}" was dropped`);
  }
  return problems;
}

/** The same for a project; [] when it has no spec or no roadmap. */
export function lintProject(root) {
  const p = readProject(root);
  return p ? lintParsed(p.spec, p.roadmap) : [];
}

/**
 * Whether docs/spec.md is darkforge's: many projects have files of that name of their own, which memory lint must
 * leave alone. It is when its table has the template's "Auto checks" column, once there is an approval, and while
 * the project is being planned or approved.
 */
export function hasProjectDocs(root, task) {
  return ["P0", "P0A"].includes(task) || fs.existsSync(path.join(root, APPROVAL_PATH)) || /^\s*\|.*\|\s*Auto checks\s*\|/im.test(read(root, SPEC_PATH) ?? "");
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
    if (!p.dependsRaw) problems.push(`${ROADMAP_PATH}: phase ${p.n} needs exactly one "Depends:" line with phase numbers or none`);
    for (const token of p.dependsRaw ?? []) {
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

const APPROVE_ID = "P0A";
const APPROVE_SLUG = "approve";
const APPROVE_BRANCH = `task/${APPROVE_ID}-${APPROVE_SLUG}`;
const APPROVE_TITLE = "Project approval";
const FINISH_HINT = `darkforge task finish ${APPROVE_ID} --title "${APPROVE_TITLE}"`;

const fail = (message) => ({ ok: false, message });
const output = (r) => [r.stdout, r.stderr].map((s) => (s ?? "").trim()).filter(Boolean).join("\n") || `exit ${r.code}`;

/**
 * Record the owner's approval of docs/spec.md on its own branch and merge it. Every check runs before the
 * branch is made, so a refusal changes nothing.
 */
export function approveProject(root, { start = startTask, finish = finishTask, now = () => new Date() } = {}) {
  const git = (...args) => run("git", args, { cwd: root });
  const loaded = loadConfig(root);
  if (!loaded.ok) return fail(loaded.error);
  const { baseBranch: base, remote } = loaded.config.git;

  const project = readProject(root);
  if (!project) return fail(`refused: ${SPEC_PATH} and ${ROADMAP_PATH} are needed; run /darkforge:plan-project`);
  const problems = lintProject(root);
  if (problems.length) return fail(["refused: the project documents are not consistent:", ...problems].join("\n"));
  if (project.spec.rightsErrors.length) return fail(["refused:", ...project.spec.rightsErrors].join("\n"));

  const branch = git("branch", "--show-current").stdout.trim();
  const status = approvalStatus(root);
  if (status.state === "valid" && branch === APPROVE_BRANCH) {
    return fail(`refused: approval ${status.approval.id} is not merged into ${base} yet; run ${FINISH_HINT} (or, once its pull request has merged, switch to ${base} and pull)`);
  }
  if (status.state === "valid") return { ok: true, message: `already approved (${status.approval.id}); nothing to do` };

  const dirty = git("status", "--porcelain", "--", ...DIRTY_PATHSPEC);
  if (branch !== base || dirty.code !== 0 || dirty.stdout.trim()) {
    const detail = dirty.code !== 0 ? output(dirty) : dirty.stdout.trimEnd();
    return fail(`refused: approve runs on a clean ${base} branch (current: ${branch || "detached HEAD"})${detail ? `:\n${detail}` : ""}`);
  }
  if (git("check-ignore", "-q", APPROVAL_PATH).code === 0) {
    return fail(`refused: git ignores ${APPROVAL_PATH}, so the approval could not be committed; ignore only the local files of .darkforge/ in .gitignore`);
  }
  // The approval branch starts from the remote base: it must hold the documents that were just checked.
  if (remote) {
    const fetched = git("fetch", "--quiet", "--", remote);
    if (fetched.code !== 0) return fail(`refused: git fetch failed:\n${output(fetched)}`);
    if (git("rev-parse", "HEAD").stdout.trim() !== git("rev-parse", `refs/remotes/${remote}/${base}`).stdout.trim()) {
      return fail(`refused: ${base} and ${remote}/${base} differ; pull or push ${base}, then re-run`);
    }
  }

  // An unmerged approval branch may hold an older spec: never build this approval on it.
  const started = start(root, APPROVE_ID, APPROVE_SLUG, { resume: false });
  if (!started.ok) return started;
  const at = now();
  const approval = writeApproval(root, at);
  applyRights(root, project.spec.rights);
  recordApproval(root, approval.id, at, project);
  const files = [APPROVAL_PATH, CONFIG_PATH];
  for (const args of [["add", "--", ...files], ["commit", "-q", "-m", `docs: project approval ${approval.id}`, "--", ...files]]) {
    const r = git(...args);
    if (r.code !== 0) return fail(`git ${args[0]} failed on ${APPROVE_BRANCH}; commit ${files.join(" and ")}, then run ${FINISH_HINT}:\n${output(r)}`);
  }
  const finished = finish(root, APPROVE_ID, { title: APPROVE_TITLE });
  if (!finished.ok) return fail(`${finished.message}\nthe approval is on ${APPROVE_BRANCH}; fix what stopped it, then run ${FINISH_HINT}`);
  return { ok: true, message: `project approved (${approval.id})\n${finished.message}` };
}

/** The memory-bank rows of an approval; task finish commits them. A re-approval adds a row of its own. */
function recordApproval(root, id, at, { spec, roadmap }) {
  const progress = path.join(root, "memory-bank", "progress.md");
  const rows = (read(root, "memory-bank/progress.md") ?? "").trimEnd();
  fs.writeFileSync(progress, `${rows}\n| ${APPROVE_ID} | ${APPROVE_BRANCH} | darkforge | - | done | - |\n`);
  const where = `Project approved (${id}) on ${at.toISOString().slice(0, 10)}. ${roadmap.length} phases, ${spec.requirements.length} requirements.`;
  fs.writeFileSync(path.join(root, "memory-bank", "activeContext.md"), setSection(read(root, "memory-bank/activeContext.md") ?? "", "## Where we are", [where]));
}

/** CLI handler: darkforge project approve | status. */
export async function projectCommand(args, ctx) {
  const [sub, ...rest] = args;
  if (!["approve", "status"].includes(sub) || rest.length) {
    ctx.stderr("usage: darkforge project approve | status\n");
    return 1;
  }
  const root = findProjectRoot(ctx.cwd);
  if (!root) {
    ctx.stderr("error: no .darkforge/config.json found; run /darkforge:init\n");
    return 1;
  }
  if (sub === "approve") {
    const r = approveProject(root);
    (r.ok ? ctx.stdout : ctx.stderr)(r.message + "\n");
    return r.ok ? 0 : 1;
  }
  const { state, approval, changed } = approvalStatus(root);
  const detail = { none: "", valid: ` (${approval?.id}, ${approval?.approvedAt})`, changed: ` (${changed.join(", ")})` }[state];
  ctx.stdout(`approval: ${state}${detail}\n`);
  return state === "valid" ? 0 : 1;
}
