// The phase steps of df run --all: planning a phase when the run reaches it, and reviewing it when its tasks are done.
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.mjs";
import { phasePlans } from "./dashboard.mjs";
import { run as exec } from "./exec.mjs";
import { checkPackage } from "./flow.mjs";
import { DIRTY_PATHSPEC } from "./gate.mjs";
import { readRecords } from "./ledger.mjs";
import { lintMemory } from "./memory.mjs";
import { archivedLines, archiveTexts, progressRows } from "./next.mjs";
import { ROADMAP_PATH, SPEC_PATH, parseRoadmap, restructureProblems } from "./project.mjs";
import { appendChiefLog, recordStep } from "./projectmemory.mjs";
import { waitingIds } from "./projectnext.mjs";
import { parseChief, parseDecision, parseManager, parseReviewReport } from "./report.mjs";
import { ensureQuestions, setNext } from "./runmemory.mjs";
import { oneLine } from "./sessionlimits.mjs";
import { readState } from "./state.mjs";
import { ID_RE, SLUG_RE, parkTask } from "./task.mjs";

const AGENTS = new URL("../../agents/", import.meta.url);
const PLAN_PATHS = ["docs/plans/", "docs/tasks/"];
/** Decisions the chief makes for one phase before the next question goes to the owner; an owner question starts the count again. */
const MAX_DECISIONS = 3;
const NEVER = "Never decide anything on the list `Never decide alone` in docs/spec.md.";
const ANSWER = "the owner answers this question";

const CHIEF = `You are the chief of an approved project that an unattended darkforge run builds phase by phase. You judge at project level; you write no code and no plans. Read what the prompt names and nothing else unless you must search for it. Run no git command that changes anything.
At a phase start you decide whether the phase can be planned as the roadmap has it. Report in one of these forms, first line first:
GO phase <n>
RESTRUCTURE: <what changed and why>
NEEDS OWNER: <the question, with the options>
After the first line:
## Brief
<GO only: what the phase manager must know that the roadmap does not say: interfaces to build on, risks, order, models that did badly>
## Log
- <one line per judgment worth remembering in a later phase>
RESTRUCTURE means that you have edited docs/roadmap.md, the only file you may change. You may split, merge and reorder phases that have no plan file yet, and change their Depends and Estimate. Every requirement and every acceptance check stays; an open question in "Blocked by" goes with each requirement of its phase, also in a split; a new phase takes the next free number.
Changing, adding or dropping a requirement needs the owner: docs/spec.md is locked. ${NEVER} The owner's answers are in memory-bank/decisions.md.`;

const MANAGER = `You are the manager of one phase of an approved project: you plan it for an unattended darkforge run, with nobody to ask.
Do steps 3 to 5 of the darkforge:plan-phase skill (with grill in plan mode and task-package-writing). The input is the phase's section in docs/roadmap.md, the requirements it names in docs/spec.md, and the owner's answers in memory-bank/decisions.md.
- Where a skill says to ask the owner, settle it from the repo or report it. An unknown that needs a spike is a question too.
- Never change the spec or the roadmap. ${NEVER}
- Write only under docs/plans and docs/tasks, and there only this phase's plan and packages.
- Run no git command that changes anything and no \`darkforge task\` command.
- Keep the phase to about 8 tasks; list what you assumed after \`Assumptions:\`.
First line of your report, one of:
PLANNED: <plan file>
QUESTION: <one question with its options, on this line>
BLOCKED: <what is missing, on this line>
Then \`Assumptions:\` followed by one \`- \` line each, or none.`;

const PLAN_CHECKER = `You check the plan of one phase before an unattended darkforge run builds it. You are read-only: change no file and run no git command that changes anything. Blocking problems are:
- a requirement in the phase's Scope (docs/roadmap.md) without a task and a named test
- work outside that Scope
- acceptance that does not match the roadmap
- a package that names an interface which neither exists in the code nor is produced by an earlier task; tasks that depend on each other in a circle
- an assumption or a choice in the plan that is on the list \`Never decide alone\` in docs/spec.md, unless an owner's answer in memory-bank/decisions.md settles it
No style nits. First line: APPROVED or CHANGES REQUIRED. Then one line per problem: \`file:line\`, what is wrong, severity \`blocking\` or \`should-fix\`.`;

const FORMATS = {
  manager: "PLANNED: <plan file>, QUESTION: <question> or BLOCKED: <what is missing>",
  decide: "DECIDED: <the choice> (with lines Reason:, Alternatives:, Assumptions:) or NEEDS OWNER: <what is missing>",
  review: "APPROVED or CHANGES REQUIRED",
};

const readText = (root, rel) => {
  try {
    return fs.readFileSync(path.join(root, rel), "utf8").replace(/^﻿/, "");
  } catch {
    return "";
  }
};
const outputLines = (r) => r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** Names of the local and remote-tracking task branches, from "task/" on. */
const taskBranches = (root) =>
  outputLines(exec("git", ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"], { cwd: root }))
    .map((ref) => ref.match(/^refs\/(?:heads|remotes\/.+?)\/(task\/.+)$/)?.[1])
    .filter(Boolean);

/**
 * Paths under docs/plans and docs/tasks that were changed on this branch since `from`, committed or not, and are not as
 * a base has them. Base updates merged in meanwhile do not count: only the branch's own commits are looked at, and a
 * path must differ from the newest commit of each base (local, remote) that the branch contains.
 */
function ownChanges(root, from, { remote, baseBranch }) {
  const git = (...args) => {
    const r = exec("git", args, { cwd: root });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${oneLine(r.stderr)}`);
    return r.stdout;
  };
  const paths = (...args) => git(...args, "--", ...PLAN_PATHS).split("\0").map((p) => p.trim()).filter(Boolean);
  const differs = (ref) => paths("diff", "--name-only", "--no-renames", "-z", ref);
  const isAncestor = (a, b) => exec("git", ["merge-base", "--is-ancestor", a, b], { cwd: root }).code === 0;
  const bases = [`refs/heads/${baseBranch}`, ...(remote ? [`refs/remotes/${remote}/${baseBranch}`] : [])].filter(
    (ref) => exec("git", ["rev-parse", "--verify", "-q", ref], { cwd: root }).code === 0,
  );
  const contained = [...new Set(bases.map((ref) => git("merge-base", ref, "HEAD").trim()))];
  const newest = contained.filter((a) => !contained.some((b) => b !== a && isAncestor(a, b)));
  const untracked = paths("ls-files", "-o", "--exclude-standard", "-z");
  // A merge that fast-forwarded put the base's commits on the first-parent line: they are the base's all the same.
  const committed = paths("log", "--first-parent", "--no-merges", "--format=", "--name-only", "--no-renames", "-z", "HEAD", "--not", from, ...bases);
  const asBase = newest.map((ref) => new Set([...differs(ref), ...untracked]));
  return [...new Set([...committed, ...differs("HEAD"), ...untracked])].filter((p) => asBase.every((s) => s.has(p))).sort();
}

/**
 * Why the plan of phase n cannot be run yet; [] when it can. With `from`, the commit the manager's branch started from,
 * only the phase's plan file and the packages it lists may have been changed under docs/plans and docs/tasks. While the phase is not recorded as planned, a task id that
 * has a progress row or a branch is taken; afterwards the phase's own tasks have them.
 */
export function planProblems(root, n, from = null) {
  const loaded = loadConfig(root);
  if (!loaded.ok) return [loaded.error];
  const plans = phasePlans(root);
  const own = plans.filter((p) => p.n === n);
  if (!own.length) return [`no plan file docs/plans/phase-${n}-<slug>.md`];
  if (own.length > 1) return [`more than one plan file for phase ${n}: ${own.map((p) => p.file).join(", ")}`];
  const [plan] = own;
  const problems = plan.tasks.length ? [] : [`${plan.file}: no task in the table under "## Tasks"`];
  const progress = progressRows(root);
  const planned = progress.get(`P${n}`)?.status === "done";
  const branches = taskBranches(root);
  const seen = new Set();
  for (const { id } of plan.tasks) {
    const bad = (why) => problems.push(`${plan.file}: task ${id}: ${why}`);
    if (!ID_RE.test(id) || /^(P\d+(A|R\d*)?|RM\d+)$/i.test(id)) {
      problems.push(`${plan.file}: "${id}" cannot be a task id; use the next free number, three digits`);
      continue;
    }
    const other = plans.find((p) => p !== plan && p.tasks.some((t) => t.id === id));
    if (seen.has(id)) bad("the id is used twice");
    else if (other) bad(`the id is used in ${other.file}`);
    else if (!planned && (progress.has(id) || branches.some((b) => b.startsWith(`task/${id}-`)))) bad("the id was used before; take the next free number");
    seen.add(id);
    const pkg = checkPackage(root, id, loaded.config);
    if (pkg.error) {
      bad(pkg.error);
      continue;
    }
    if (!SLUG_RE.test(pkg.slug)) bad(`the package name needs lowercase words joined by single hyphens after the id (got "${pkg.slug}")`);
    for (const { agent } of [pkg.implementer, pkg.reviewer]) if (!fs.existsSync(new URL(`${agent}.md`, AGENTS))) bad(`there is no agent "${agent}"`);
  }
  const listed = (p) => p === plan.file || plan.tasks.some(({ id }) => id && p.startsWith(`docs/tasks/${id}-`) && p.endsWith(".md"));
  for (const p of from ? ownChanges(root, from, loaded.config.git) : []) {
    if (!listed(p)) problems.push(`${p}: not part of the plan of phase ${n}; put it back as it was, or remove it if it is new`);
  }
  // Rule 4 wants the row of the active step, which Node writes once the plan is approved.
  return [...problems, ...lintMemory(root).problems.filter((p) => !p.endsWith("(rule 4)"))];
}

/** Ledger tokens of phase n: its planning, its tasks and its reviews. */
export function phaseTokens(root, n) {
  const ids = new Set(phasePlans(root).filter((p) => p.n === n).flatMap((p) => p.tasks.map((t) => t.id)));
  const step = new RegExp(`^P${n}(R\\d*)?$`, "i");
  return readRecords(root).reduce((sum, r) => sum + ((ids.has(r.task) || step.test(r.task ?? "")) && Number.isFinite(r.tokens) ? r.tokens : 0), 0);
}

/**
 * ctx, from run.mjs: root, config, getRun, save, session, checkpoint, needApproval, openBranch, finishAndWait, askOwner,
 * autoDecision, decider (system text), note, now, git1, base, localMode. `carry` is the run.current of an interrupted
 * step, else null. A step may return { stop: reason } to end the run.
 *
 * run.phases[n]: go, brief and log of the chief's GO; manager (session id); questions [{ id, text }] put to the owner;
 * asks (decisions made since the last of them). run.restructured: the roadmap was changed since the last GO.
 */
export function projectSteps(ctx) {
  const { root, config, getRun, save, git1 } = ctx;
  const managerModel = config.routing.high.reviewer.model;
  const chiefModel = config.run.chiefModel || managerModel;
  const phase = (n) => getRun().phases[n] ?? {};
  const savePhase = (n, patch) => save({ phases: { ...getRun().phases, [n]: { ...phase(n), ...patch } } });
  const cur = (patch) => save({ current: { ...(getRun().current ?? {}), ...patch } });
  const dirty = (...paths) => git1(["status", "--porcelain", "--", ...paths]).stdout.trim() !== "";

  /** Commit what changed under `paths` on the current branch. */
  const commit = (paths, message) => {
    if (!dirty(...paths)) return;
    const must = (args) => {
      const r = git1(args);
      if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${oneLine(r.stderr || r.stdout)}`);
    };
    must(["add", "-A", "--", ...paths]);
    // A file rewritten with other line endings only is dirty until it is added.
    if (git1(["diff", "--cached", "--quiet", "--", ...paths]).code !== 0) must(["commit", "-q", "-m", message, "--", ...paths]);
  };

  /**
   * One session whose report `read(text)` can read (null: it cannot). An unreadable report or a timeout is asked for once
   * more in the same session; null when that fails too. `fresh` is the prompt for a new session when o.resume cannot be
   * resumed. keep(sessionId) is called after each session.
   */
  async function ask({ fresh = null, keep = () => {}, ...o }, read, format) {
    const one = async (x) => {
      ctx.checkpoint();
      if (x.role === "chief") ctx.needApproval();
      const r = await ctx.session(x);
      keep(r.sessionId);
      return { r, report: r.timedOut ? null : read(r.reportText) };
    };
    let a = await one(o);
    if (!a.report && o.resume && fresh && !a.r.timedOut && a.r.code !== 0) {
      o = { ...o, resume: undefined, prompt: fresh };
      a = await one(o);
    }
    if (a.report) return a.report;
    const again = `Your last session ended without a report that can be read. Finish the work if it is not done, then report again. First line: ${format}.`;
    const resume = a.r.sessionId ?? undefined;
    return (await one({ ...o, resume, prompt: resume ? again : (fresh ?? o.prompt) })).report;
  }

  /** Set phase n aside with a question; what is on the open branch is committed there. */
  function askPhase(n, reason, condition = ANSWER) {
    ctx.askOwner(`P${n}`, reason, condition);
    const id = getRun().skipped.at(-1).q;
    savePhase(n, { questions: [...(phase(n).questions ?? []), { id, text: oneLine(reason, 1000) }], asks: 0 });
  }

  /** What is settled for phase n, as prompt lines: the owner's answers to its questions and its automatic decisions. */
  function settled(n) {
    const rows = [...archivedLines(archiveTexts(root), "decisions"), ...readText(root, "memory-bank/decisions.md").split(/\r?\n/)]
      .map((l) => l.split("|").map((c) => c.trim()))
      .filter((c) => /^D-\d+$/.test(c[1] ?? ""));
    const answers = (phase(n).questions ?? []).flatMap((q) =>
      rows.filter((c) => new RegExp(`\\b${q.id}\\b`).test(c[3] ?? "")).map((c) => `Owner answer ${c[1]} to the question "${q.text}": ${c[3]}`),
    );
    // The row of an answer may still be on another branch.
    const last = getRun().answers[`P${n}`];
    if (last && !answers.some((a) => a.includes(`${last.split(":")[0]}:`))) answers.push(`Owner answer to ${last}`);
    return [...answers, ...rows.filter((c) => c.at(-2) === `P${n}`).map((c) => `Decision ${c[1]}: ${c[3]}`)];
  }

  /**
   * The chief decides a question of phase n: { choice, id }, recorded as an automatic decision on the open branch. Null
   * when it went to the owner.
   */
  async function decide(n, question) {
    const made = phase(n).asks ?? 0;
    if (config.run.autonomy !== "decide-safe" || made >= MAX_DECISIONS) {
      askPhase(n, question);
      return null;
    }
    const d = await ask(
      {
        task: `P${n}`, step: "decide", phase: "orchestrator", role: "chief", systemText: `${ctx.decider}\n${NEVER}`, model: chiefModel, readOnly: true,
        prompt: [`Phase ${n} of docs/roadmap.md, its manager at work on the checked-out branch. The question: ${question}`, ...settled(n), `Answer with ${FORMATS.decide}.`].join("\n"),
      },
      (text) => {
        const r = parseDecision(text);
        return r.what === "decision report unreadable" ? null : r;
      },
      FORMATS.decide,
    );
    if (d?.kind !== "decided") {
      askPhase(n, `${question} (${d?.what ?? "the chief gave no readable decision"})`);
      return null;
    }
    const id = ctx.autoDecision(`P${n}`, d);
    savePhase(n, { asks: made + 1 });
    return { choice: d.choice, id };
  }

  /**
   * finishAndWait for a phase step: {} when it landed, { refused } while the step is still active, { stop } when the
   * merge had already started.
   */
  async function finishStep(id, title, branch) {
    const f = await ctx.finishAndWait(id, title, branch);
    if (f.ok) return {};
    const last = f.message.split(/\r?\n/).filter((l) => l.trim() && !/^next: fix round/.test(l)).at(-1) ?? "no reason given";
    if (readState(root).task !== id) return { stop: `finish of ${id} refused after the merge started; fix by hand: ${oneLine(last, 500)}` };
    return { refused: oneLine(last) };
  }

  /** The memory-bank records of a step that is about to finish, committed on its branch. */
  function recordBranch(n, { log, ...row }) {
    const run = getRun();
    appendChiefLog(root, n, log);
    recordStep(root, { status: "done", ...row });
    ensureQuestions(root, run.questions, run.answered);
    setNext(root, run.skipped.map((s) => s.task));
    commit(["memory-bank"], `docs: ${row.id} memory bank`);
  }

  // ---------- phase start: the chief, on task/RM<nn>-roadmap ----------

  const roadmapBranch = (id) => `task/${id}-roadmap`;

  /** A number without a progress row (also archived) and without a branch: a row on the base makes a PR count as landed. */
  const newRoadmapId = () => {
    const used = [...progressRows(root).keys(), ...taskBranches(root).map((b) => b.slice("task/".length).split("-")[0])];
    return `RM${String(Math.max(0, ...used.map((id) => Number(id.match(/^RM(\d+)$/i)?.[1] ?? 0))) + 1).padStart(2, "0")}`;
  };

  /** Phases with a plan file here, or on a plan branch that is set aside. */
  const plannedPhases = () => {
    const drafts = taskBranches(root)
      .map((b) => b.match(/^task\/P(\d+)-plan$/))
      .filter((m) => m && outputLines(git1(["ls-tree", "--name-only", m[0], "docs/plans/"])).some((f) => f.startsWith(`docs/plans/phase-${m[1]}-`)))
      .map((m) => Number(m[1]));
    return [...phasePlans(root).map((p) => p.n), ...drafts];
  };

  /**
   * Undo the roadmap edit and drop the branch: { kept }, where a copy of the edit is (or ""), or { stop }. Owner's
   * answers written to the memory bank meanwhile move to the base; a branch with anything else uncommitted on it stays.
   */
  function dropRoadmap(id) {
    const branch = roadmapBranch(id);
    const on = git1(["branch", "--show-current"]).stdout.trim();
    if (on !== branch) return { stop: `${id} is active, but ${on || "a detached HEAD"} is checked out; switch to ${branch} and start darkforge run --all again` };
    let kept = "";
    if (dirty(ROADMAP_PATH)) {
      if (fs.existsSync(path.join(root, ROADMAP_PATH))) {
        kept = `.darkforge/runs/${getRun().id}/roadmap-${id}-${Date.now()}.md`;
        fs.mkdirSync(path.dirname(path.join(root, kept)), { recursive: true });
        fs.copyFileSync(path.join(root, ROADMAP_PATH), path.join(root, kept));
      }
      git1(["restore", "--source=HEAD", "--staged", "--worktree", "--", ROADMAP_PATH]);
    }
    const head = () => git1(["rev-parse", "HEAD"]).stdout.trim();
    const start = head();
    commit(["memory-bank"], "docs: owner records");
    const records = head();
    let drop = !dirty(...DIRTY_PATHSPEC);
    const parked = parkTask(root, id, { reason: "roadmap step" });
    if (!parked.ok) return { stop: `${id} cannot be left: ${oneLine(parked.message)}` };
    if (records !== start && git1(["cherry-pick", records]).code !== 0) {
      git1(["cherry-pick", "--abort"]);
      drop = false;
    }
    if (drop) git1(["branch", "-D", branch]);
    return { kept };
  }

  /** Merge a recorded roadmap change; the loop then picks the next phase from the new roadmap. */
  async function mergeRoadmap(n, id) {
    const f = await finishStep(id, `Roadmap change before phase ${n}`, roadmapBranch(id));
    if (!f.refused) return f;
    save({ restructured: false });
    askPhase(n, `the roadmap change on ${roadmapBranch(id)} could not be merged: ${f.refused}`, "the owner resolves what is named here");
    return {};
  }

  /** The chief's phase start: { go: true }, else what planPhase returns. */
  async function startPhase(n) {
    let id = newRoadmapId();
    const open = () => {
      save({ current: { kind: "roadmap", phase: n, task: id, step: "chief" } });
      return ctx.openBranch(id, "roadmap");
    };
    let opened = open();
    // Its fetch may have shown a remote branch with this number.
    if (!opened.ok && !opened.condition && newRoadmapId() !== id) {
      id = newRoadmapId();
      opened = open();
    }
    if (!opened.ok && !opened.condition) {
      save({ current: null });
      return { stop: `cannot start ${roadmapBranch(id)}: ${oneLine(opened.message, 500)}` };
    }
    if (!opened.ok) {
      const left = dropRoadmap(id);
      if (left.stop) return left;
      askPhase(n, opened.message, opened.condition);
      return {};
    }

    const spec = readText(root, SPEC_PATH);
    const before = readText(root, ROADMAP_PATH);
    const progress = [...progressRows(root)];
    const reviewed = parseRoadmap(before).filter((p) => progress.some(([row, r]) => new RegExp(`^P${p.n}R\\d*$`, "i").test(row) && r.status === "done"));
    const again = getRun().restructured === true;
    const allowed = again ? ["GO", "NEEDS OWNER"] : ["GO", "RESTRUCTURE", "NEEDS OWNER"];
    const format = [`GO phase ${n}`, ...allowed.slice(1).map((w) => `${w}: <text>`)].join(", or ");
    const report = await ask(
      {
        task: id, step: "chief", phase: "orchestrator", role: "chief", systemText: CHIEF, model: chiefModel, allow: [ROADMAP_PATH],
        prompt: [
          `Phase start: phase ${n}.`,
          "Read docs/roadmap.md, memory-bank/chief.md and the `## After phase` sections of memory-bank/systemPatterns.md.",
          `Tokens of the reviewed phases: ${reviewed.map((p) => `phase ${p.n} used ${phaseTokens(root, p.n)}, estimate ${p.estimate ?? "none"}`).join("; ") || "none reviewed yet"}.`,
          ...settled(n),
          ...(again ? ["The roadmap was restructured just before this; RESTRUCTURE is not available now."] : []),
          `First line of your report: ${format}.`,
        ].join("\n"),
      },
      (text) => {
        const r = parseChief(text, allowed);
        const named = r.kind === "GO" ? r.detail.match(/^phase\s+(\d+)/i) : null;
        return r.kind === "unknown" || (named && Number(named[1]) !== n) ? null : r;
      },
      format,
    );

    const problems = [];
    if (report?.kind === "RESTRUCTURE") {
      const after = readText(root, ROADMAP_PATH);
      if (readText(root, SPEC_PATH) !== spec) problems.push("docs/spec.md was changed");
      if (after === before) problems.push("docs/roadmap.md was not changed");
      problems.push(...restructureProblems(before, after, spec, plannedPhases(), waitingIds(root)));
      if (!problems.length) {
        commit([ROADMAP_PATH], `docs: roadmap change before phase ${n}`);
        recordBranch(n, {
          id, branch: roadmapBranch(id), agent: "chief", model: chiefModel, where: `Roadmap changed before phase ${n} (${id}, run ${getRun().id}).`,
          log: [`- ${id}, roadmap changed: ${oneLine(report.detail, 500) || "no reason given"}`, ...report.log.map((l) => `- ${l}`)],
        });
        save({ restructured: true, current: { ...getRun().current, recorded: true } });
        return mergeRoadmap(n, id);
      }
    }

    const left = dropRoadmap(id);
    if (left.stop) return left;
    if (report?.kind === "GO") {
      // A manager session from before this GO knows another brief.
      savePhase(n, { go: true, brief: report.brief, log: report.log, manager: null });
      save({ restructured: false });
      return { go: true };
    }
    if (problems.length) {
      const copy = left.kept && ` (its version: ${left.kept})`;
      askPhase(n, `the chief's roadmap change was discarded: ${problems[0]}${copy}; its reason: ${report.detail}`, "the owner decides whether the roadmap changes");
    } else askPhase(n, report ? report.detail || "the chief needs the owner and gave no question" : "the chief gave no readable report at the phase start");
    return {};
  }

  // ---------- planning: the manager and the plan checker, on task/P<n>-plan ----------

  /** The commit of the base that the open branch was started from or last updated to. */
  const startCommit = () => git1(["merge-base", ctx.base, "HEAD"]).stdout.trim();

  /** Files of docs/plans and docs/tasks that this branch changed, committed or not. */
  const draftFiles = () => {
    const from = startCommit();
    return [...outputLines(git1(["diff", "--name-only", from, "--", ...PLAN_PATHS])), ...outputLines(git1(["ls-files", "-o", "--exclude-standard", "--", ...PLAN_PATHS]))];
  };

  /** One manager session with run.current.todo, or the start of its work. Null when its report cannot be read. */
  async function managerSession(n) {
    const { manager, brief } = phase(n);
    const { todo } = getRun().current;
    const drafts = draftFiles();
    const fresh = [
      `Plan phase ${n}.`,
      `You are on branch task/P${n}-plan.`,
      ...(brief ? [`The chief's brief:\n${brief}`] : []),
      ...settled(n),
      ...(drafts.length ? [`An earlier session already wrote these files; continue from them: ${drafts.join(", ")}`] : []),
      ...(todo ? [todo] : []),
    ].join("\n");
    const goOn = [`Continue planning phase ${n} from what is on branch task/P${n}-plan; read its section in docs/roadmap.md again.`, ...settled(n)].join("\n");
    const r = await ask(
      {
        task: `P${n}`, step: "manager", phase: "implement", role: "manager", systemText: MANAGER, model: managerModel, allow: PLAN_PATHS,
        resume: manager ?? undefined,
        prompt: manager ? (todo ?? goOn) : fresh,
        fresh,
        keep: (id) => savePhase(n, { manager: id ?? null }),
      },
      (text) => {
        const m = parseManager(text);
        return m.kind === "unknown" ? null : m;
      },
      FORMATS.manager,
    );
    if (!r) savePhase(n, { manager: null });
    return r;
  }

  /** The manager works until it reports PLANNED; the chief decides its questions. Null when the phase was set aside. */
  async function manage(n) {
    for (;;) {
      if (!getRun().current.question) {
        const r = await managerSession(n);
        if (r?.kind === "planned") return r;
        if (!r) {
          askPhase(n, `the manager of phase ${n} gave no readable report`, "the owner checks why the session cannot finish");
          return null;
        }
        cur({ question: r.detail || `the manager of phase ${n} reported ${r.kind.toUpperCase()} without saying what is missing` });
      }
      const d = await decide(n, getRun().current.question);
      if (!d) return null;
      cur({ question: null, todo: `Decision ${d.id}: ${d.choice}. It is in memory-bank/decisions.md. Continue.` });
    }
  }

  /** { ok: true }, the problems of the plan as { first, text }, or null when the phase was set aside. */
  async function checkPlan(n) {
    const found = planProblems(root, n, startCommit());
    if (found.length) return { first: found[0], text: found.join("\n") };
    const assumptions = getRun().current.assumptions ?? [];
    const report = await ask(
      {
        task: `P${n}`, step: "plan-check", phase: "review", role: "plan-checker", systemText: PLAN_CHECKER, model: managerModel, readOnly: true,
        prompt: [
          `Check the plan of phase ${n}: ${phasePlans(root).find((p) => p.n === n).file} and its packages in docs/tasks, against \`## Phase ${n}\` in docs/roadmap.md.`,
          `Files changed on this branch: ${draftFiles().join(", ")}`,
          `The manager's assumptions:${assumptions.length ? `\n${assumptions.map((a) => `- ${a}`).join("\n")}` : " none"}`,
          ...settled(n),
        ].join("\n"),
      },
      (text) => {
        const r = parseReviewReport(text);
        return r.blocking[0] === "reviewer report unreadable" ? null : { ...r, text };
      },
      FORMATS.review,
    );
    if (!report) {
      askPhase(n, `the plan checker of phase ${n} gave no readable report`, "the owner checks why the session cannot finish");
      return null;
    }
    return report.approved ? { ok: true } : { first: report.blocking[0], text: report.text.trim() };
  }

  /** Send problems back to the manager; past the fix rounds the chief decides, for one last round. False when the phase was set aside. */
  async function sendBack(n, { first, text }) {
    const round = (getRun().current.round ?? 0) + 1;
    const max = config.escalation.askOwnerAfterFixRounds;
    let todo = `Fix these problems of the plan, then report again:\n${text}`;
    if (round > max + 1) {
      askPhase(n, `the plan of phase ${n} is still not approved: ${first}`, `the owner decides how to fix: ${first}`);
      return false;
    }
    if (round > max) {
      const d = await decide(n, `the plan of phase ${n} is not approved after ${max} fix rounds; how is this to be fixed: ${text}`);
      if (!d) return false;
      todo = `Decision ${d.id}: ${d.choice}. It is in memory-bank/decisions.md.\n${todo}`;
    }
    cur({ step: "manager", round, todo });
    return true;
  }

  /** From a new or continued plan branch to the merged plan. run.current says where an interrupted step goes on. */
  async function writePlan(n, carry) {
    const id = `P${n}`;
    const branch = `task/${id}-plan`;
    if (carry?.kind !== "plan") save({ current: { kind: "plan", phase: n, task: id, step: "manager" } });
    const opened = ctx.openBranch(id, "plan");
    if (!opened.ok && !opened.condition) {
      save({ current: null });
      return { stop: `cannot start ${branch}: ${oneLine(opened.message, 500)}` };
    }
    if (!opened.ok) {
      askPhase(n, opened.message, opened.condition);
      return {};
    }
    while (getRun().current.step !== "finish") {
      if (getRun().current.step === "manager") {
        const m = await manage(n);
        if (!m) return {};
        cur({ step: "check", assumptions: m.assumptions, todo: null });
      }
      let found = await checkPlan(n);
      if (!found) return {};
      ctx.checkpoint();
      // The owner rejected a decision of this phase meanwhile.
      const notes = getRun().rejectNotes[id] ?? [];
      if (notes.length) {
        found = { first: found.first ?? notes[0], text: [found.text, ...notes].filter(Boolean).join("\n") };
        save({ rejectNotes: { ...getRun().rejectNotes, [id]: [] } });
      }
      if (!found.ok) {
        if (!(await sendBack(n, found))) return {};
        continue;
      }
      commit(PLAN_PATHS, `docs: phase ${n} plan`);
      recordBranch(n, { id, branch, agent: "manager", model: managerModel, where: `Phase ${n} planned by the run ${getRun().id}.`, log: (phase(n).log ?? []).map((l) => `- ${l}`) });
      // Logged once, also when the plan is recorded again after a refused finish.
      savePhase(n, { log: [] });
      cur({ step: "finish" });
    }
    const f = await finishStep(id, `Phase ${n} plan`, branch);
    if (!f.refused) return f;
    askPhase(n, `the plan of phase ${n} could not be merged: ${f.refused}`, "the owner resolves what is named here");
    return {};
  }

  async function planPhase(n, carry) {
    const id = `P${n}`;
    if (carry?.kind === "plan") return writePlan(n, carry);
    if (carry?.kind === "roadmap") {
      if (carry.recorded) return mergeRoadmap(n, carry.task);
      // The chief is asked again, from the roadmap as it was.
      const left = dropRoadmap(carry.task);
      if (left.stop) return left;
    }
    // Its PR would count as landed at once, and the phase would be planned for ever.
    if (progressRows(root).get(id)?.status === "done") {
      askPhase(n, `${id} is done in memory-bank/progress.md, but phase ${n} has no plan with tasks`, `the owner restores docs/plans/phase-${n}-*.md or removes the ${id} row`);
      return {};
    }
    const started = git1(["rev-parse", "--verify", "-q", `refs/heads/task/${id}-plan`]).code === 0;
    if (!(phase(n).go && started)) {
      const r = await startPhase(n);
      if (!r.go) return r;
    }
    return writePlan(n, null);
  }

  return {
    planPhase,
    decide,
    reviewPhase: async (n) => ({ stop: `phase ${n} has to be reviewed with /darkforge:phase-review; then start darkforge run --all again` }),
  };
}
