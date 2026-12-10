// The phase steps of df run --all: planning a phase when the run reaches it. Its review is in phasereview.mjs.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { phasePlans } from "./dashboard.mjs";
import { DIRTY_PATHSPEC } from "./gate.mjs";
import { archivedLines, archiveTexts, progressRows } from "./next.mjs";
import { phaseTokens, reviewSteps, TOKENS_COUNT } from "./phasereview.mjs";
import { PLAN_PATHS, memoryProblems, outputLines, planProblems, taskBranches } from "./plancheck.mjs";
import { ROADMAP_PATH, SPEC_PATH, parseRoadmap, restructureProblems } from "./project.mjs";
import { appendChiefLog, recordStep } from "./projectmemory.mjs";
import { waitingIds, waitingPhases } from "./projectnext.mjs";
import { parseChief, parseDecision, parseManager, parseReviewReport } from "./report.mjs";
import { ensureQuestions, setNext } from "./runmemory.mjs";
import { oneLine } from "./sessionlimits.mjs";
import { readState } from "./state.mjs";
import { parkTask } from "./task.mjs";

export { phaseChecks, phaseTokens } from "./phasereview.mjs";

/** Decisions the chief makes for one phase before the next question goes to the owner; an owner question starts the count again. */
const MAX_DECISIONS = 3;
/** The rule of every automatic decision in a project with a spec: the owner's list stays the owner's. */
export const NEVER = "Never decide anything on the list `Never decide alone` in docs/spec.md.";
const ANSWER = "the owner answers this question";
/** Characters of a phase question that the owner gets to see: it holds the options and the chief's reason. */
const QUESTION_MAX = 1000;
/** Characters of one part of a prompt; of a longer one the prompt has the start, and a file the whole. */
const PART_MAX = 3000;
const PART_START = 1500;

const CHIEF_ROLE = `You are the chief of an approved project that an unattended darkforge run builds phase by phase. You judge at project level; you write no code and no plans. Read what the prompt names and nothing else unless you must search for it. Run no git command that changes anything.`;

const CHIEF = `${CHIEF_ROLE}
At a phase start you decide whether the phase can be planned as the roadmap has it. Report in one of these forms, first line first:
GO phase <n>
RESTRUCTURE: <what changed and why>
NEEDS OWNER: <the question>
<NEEDS OWNER only: its options and your reason, on the lines directly below, before any heading>
After the first line:
## Brief
<GO only: what the phase manager must know that the roadmap does not say: interfaces to build on, risks, order, models that did badly>
## Log
- <one line per judgment worth remembering in a later phase>
RESTRUCTURE means that you have edited docs/roadmap.md, the only file you may change. You may split, merge and reorder phases that have no plan file yet, and change their Depends and Estimate. Every requirement and every acceptance check stays; an open question in "Blocked by" goes with each requirement of its phase, also in a split; a phase that an open question under "Waiting on owner" blocks keeps its Scope; a new phase takes the next free number.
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

/**
 * ctx, from run.mjs: root, config, getRun, save, session, checkpoint, needApproval, openBranch, finishAndWait, askOwner,
 * autoDecision, decider (system text), note, now, git1, base, localMode. `carry` is the run.current of an interrupted
 * step, else null. A step may return { stop: reason } to end the run.
 *
 * run.phases[n]: go ("new" until the plan branch is open, then true), brief and log of the chief's GO; manager (session id); questions [{ id, text }] put to the owner;
 * asks (decisions made since the last of them); the rest is the review's (phasereview.mjs). run.restructured: the roadmap was changed since the last GO.
 */
export function projectSteps(ctx) {
  const { root, config, getRun, save, git1 } = ctx;
  const managerModel = config.routing.high.reviewer.model;
  const chiefModel = config.run.chiefModel || managerModel;
  const phase = (n) => getRun().phases[n] ?? {};
  const savePhase = (n, patch) => save({ phases: { ...getRun().phases, [n]: { ...phase(n), ...patch } } });
  const cur = (patch) => save({ current: { ...(getRun().current ?? {}), ...patch } });
  /** A handoff line of the run log for the dashboard; never stops the run. */
  const handoff = (from, to, kind, label, task) => ctx.handoff?.(from, to, kind, label, task);
  const head = () => git1(["rev-parse", "HEAD"]).stdout.trim();
  const dirty = (...paths) => git1(["status", "--porcelain", "--", ...paths]).stdout.trim() !== "";

  /** Commit what changed under `paths` on the current branch. */
  const commit = (all, message) => {
    // git add refuses a path that does not exist yet.
    const paths = all.filter((p) => dirty(p));
    if (!paths.length) return;
    const must = (args) => {
      const r = git1(args);
      if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${oneLine(r.stderr || r.stdout)}`);
    };
    must(["add", "-A", "--", ...paths]);
    // A file rewritten with other line endings only is dirty until it is added.
    if (git1(["diff", "--cached", "--quiet", "--", ...paths]).code !== 0) must(["commit", "-q", "-m", message, "--", ...paths]);
  };

  /** A part of a prompt that may be long: a prompt is a command-line argument, and Windows takes about 32,000 characters. */
  function part(name, text) {
    if (text.length <= PART_MAX) return text;
    const rel = `.darkforge/runs/${getRun().id}/${name}-${crypto.createHash("sha256").update(text).digest("hex").slice(0, 12)}.md`;
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), `${text}\n`);
    return `${text.slice(0, PART_START)}\n(cut here; read all of it in ${rel} before you start)`;
  }

  /**
   * One session whose report `read(text, { last, undone })` can read (null: it cannot; { retry }: what to ask for instead,
   * not on the `last` attempt). `undone`: what Node undid after the session, as in run.cleaned. An unreadable report or a timeout is asked for once
   * more in the same session (with what `redo(undone)` says, when it says something: then no report of the first attempt
   * counts), and so is the report of a session that failed; null when that fails too. `fresh` is the prompt for a new session when o.resume cannot be
   * resumed. keep(sessionId) is called after each session. o.lead: see limitwait.mjs; what a session that hit the usage limit
   * changed is in `undone` too.
   * A read-only session may change nothing, in no way: the open branch's documents are committed first, and whatever it
   * changes or commits is undone.
   */
  async function ask({ fresh = null, keep = () => {}, redo = () => null, ...o }, read, format) {
    const one = async (x, last = false) => {
      ctx.checkpoint();
      if (x.role === "chief") ctx.needApproval();
      if (x.readOnly) commit([...PLAN_PATHS, "memory-bank"], `wip: before ${x.step} of ${x.task}`);
      const cleaned = getRun().cleaned.length;
      const r = await ctx.session(x.readOnly ? { ...x, allow: [] } : x);
      keep(r.sessionId);
      const undone = getRun().cleaned.slice(cleaned);
      return { r, undone, report: r.timedOut || r.code !== 0 ? null : read(r.reportText, { last, undone }) };
    };
    let a = await one({ ...o, fresh });
    if (!a.report && o.resume && fresh && !a.r.timedOut && a.r.code !== 0) {
      o = { ...o, resume: undefined, prompt: fresh };
      a = await one(o);
    }
    // Also after a timeout or an error: the session does not know that its changes are gone.
    const retry = redo(a.undone) ?? a.report?.retry;
    if (a.report && !retry) return a.report;
    const again = retry ?? `Your last session ended without a report that can be read. Finish the work if it is not done, then report again. First line: ${format}.`;
    const resume = a.r.sessionId ?? undefined;
    const anew = [fresh ?? o.prompt, ...(retry ? [retry] : [])].join("\n");
    return (await one({ ...o, resume, prompt: resume ? again : anew, fresh: anew }, true)).report;
  }

  /** Set phase n aside with a question; what is on the open branch is committed there. */
  function askPhase(n, reason, condition = ANSWER) {
    ctx.askOwner(`P${n}`, reason, condition, QUESTION_MAX);
    const id = getRun().skipped.at(-1).q;
    savePhase(n, { questions: [...(phase(n).questions ?? []), { id, text: oneLine(reason, QUESTION_MAX) }], asks: 0, failed: [] });
  }

  /** What is settled for phase n, as prompt lines: the owner's answers to its questions and its automatic decisions. */
  function settled(n) {
    const rows = [...archivedLines(archiveTexts(root), "decisions"), ...readText(root, "memory-bank/decisions.md").split(/\r?\n/)]
      .map((l) => l.split("|").map((c) => c.trim()))
      .filter((c) => /^D-\d+$/.test(c[1] ?? ""));
    const answers = (phase(n).questions ?? []).flatMap((q) =>
      rows.filter((c) => c.at(-2) === "owner" && c[3].startsWith(`Answer to ${q.id}:`)).map((c) => `Owner answer ${c[1]} to the question "${q.text}": ${c[3]}`),
    );
    // The row of an answer may still be on another branch.
    const last = getRun().answers[`P${n}`];
    if (last && !answers.some((a) => a.includes(`${last.split(":")[0]}:`))) answers.push(`Owner answer to ${last}`);
    const all = [...answers, ...rows.filter((c) => c.at(-2) === `P${n}`).map((c) => `Decision ${c[1]}: ${c[3]}`)];
    return all.length ? [part(`P${n}-decisions`, all.join("\n"))] : [];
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
        prompt: [`Phase ${n} of docs/roadmap.md, its manager at work on the checked-out branch. The question: ${part(`P${n}-question`, question)}`, ...settled(n), `Answer with ${FORMATS.decide}.`].join("\n"),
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
   * merge had already started or the step's branch is no longer checked out.
   */
  async function finishStep(id, title, branch) {
    const f = await ctx.finishAndWait(id, title, branch);
    if (f.ok) return {};
    const last = f.message.split(/\r?\n/).filter((l) => l.trim() && !/^next: fix round/.test(l)).at(-1) ?? "no reason given";
    if (readState(root).task !== id) return { stop: `finish of ${id} refused after the merge started; fix by hand: ${oneLine(last, 500)}` };
    const on = git1(["branch", "--show-current"]).stdout.trim();
    if (on !== branch) return { stop: `finish of ${id} refused, and ${on || "a detached HEAD"} is checked out instead of ${branch}; fix by hand: ${oneLine(last, 500)}` };
    return { refused: oneLine(last) };
  }

  /** The memory-bank records of a step that is about to finish, committed on its branch. Interrupted, it can be done again. */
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

  /** Undo the chief's edit of the roadmap. Returns where a copy of it is, or "". */
  function undoRoadmap(id) {
    if (!dirty(ROADMAP_PATH)) return "";
    let kept = "";
    if (fs.existsSync(path.join(root, ROADMAP_PATH))) {
      kept = `.darkforge/runs/${getRun().id}/roadmap-${id}-${Date.now()}.md`;
      fs.mkdirSync(path.dirname(path.join(root, kept)), { recursive: true });
      fs.copyFileSync(path.join(root, ROADMAP_PATH), path.join(root, kept));
    }
    git1(["restore", "--source=HEAD", "--staged", "--worktree", "--", ROADMAP_PATH]);
    return kept;
  }

  /** What the owner's requests wrote to the memory bank of the open roadmap branch, as commits of its own. */
  const OWNER_RECORDS = "docs: owner records";

  /**
   * Undo the roadmap edit and drop the branch: { kept }, where a copy of the edit is (or ""), or { stop }. Owner's
   * answers written to the memory bank meanwhile move to the base; a branch with anything else uncommitted on it stays.
   * Records of a roadmap change that the engine was writing when it died (run.current.recording) go with the branch.
   */
  function dropRoadmap(id) {
    const branch = roadmapBranch(id);
    const on = git1(["branch", "--show-current"]).stdout.trim();
    if (on !== branch) return { stop: `${id} is active, but ${on || "a detached HEAD"} is checked out; switch to ${branch} and start darkforge run --all again` };
    const kept = undoRoadmap(id);
    commit(["memory-bank"], getRun().current?.recording ? "docs: unfinished records" : OWNER_RECORDS);
    const log = outputLines(git1(["log", "--reverse", "--no-merges", "--format=%H %s", "HEAD", "--not", ctx.base, `refs/heads/${config.git.baseBranch}`]));
    const records = log.filter((l) => l.slice(l.indexOf(" ") + 1) === OWNER_RECORDS).map((l) => l.split(" ", 1)[0]);
    let drop = !dirty(...DIRTY_PATHSPEC);
    const parked = parkTask(root, id, { reason: "roadmap step" });
    if (!parked.ok) return { stop: `${id} cannot be left: ${oneLine(parked.message)}` };
    if (records.length && git1(["cherry-pick", ...records]).code !== 0) {
      git1(["cherry-pick", "--abort"]);
      drop = false;
      // Verdicts and answers recorded there would never reach the base: the owner moves them.
      const what = `${branch} was kept: its "${OWNER_RECORDS}" commits could not be cherry-picked onto ${config.git.baseBranch}; cherry-pick or merge them into ${config.git.baseBranch} by hand, then delete ${branch}`;
      save({ keptBranches: [...(getRun().keptBranches ?? []), what] });
      ctx.note("darkforge run", what);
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
          `Tokens of the reviewed phases (${TOKENS_COUNT}): ${reviewed.map((p) => `phase ${p.n} used ${phaseTokens(root, p.n)}, estimate ${p.estimate ?? "none"}`).join("; ") || "none reviewed yet"}.`,
          ...settled(n),
          ...(again ? ["The roadmap was restructured just before this; RESTRUCTURE is not available now."] : []),
          `First line of your report: ${format}.`,
        ].join("\n"),
        // A new chief judges the roadmap as it is, not a half-made change; a resumed one knows its own edit.
        lead: (resumed) => {
          if (!resumed) undoRoadmap(id);
        },
      },
      (text) => {
        const r = parseChief(text, allowed);
        if (r.kind === "unknown") return null;
        if (r.kind !== "GO") return r;
        // Only `GO phase <n>` is a GO: `GO/NO-GO: NO-GO`, a bare GO or a NO-GO anywhere on the line is asked again.
        const named = r.detail.match(/^phase\s+(\d+)/i);
        return named && Number(named[1]) === n && !/\bNO[\s_-]*GO\b/i.test(r.detail) ? r : null;
      },
      format,
    );

    if (report?.kind === "GO") handoff("chief", "manager", "chief", `GO phase ${n}`, `P${n}`);
    else if (report?.kind === "RESTRUCTURE") handoff("chief", "memory", "chief", "RESTRUCTURE", `P${n}`);
    else if (report?.kind === "NEEDS OWNER") handoff("chief", "owner", "owner", "NEEDS OWNER", `P${n}`);
    const problems = [];
    if (report?.kind === "RESTRUCTURE") {
      const after = readText(root, ROADMAP_PATH);
      if (readText(root, SPEC_PATH) !== spec) problems.push("docs/spec.md was changed");
      if (after === before) problems.push("docs/roadmap.md was not changed");
      problems.push(...restructureProblems(before, after, spec, plannedPhases(), waitingIds(root), waitingPhases(root)));
      if (!problems.length) {
        commit(["memory-bank"], OWNER_RECORDS);
        cur({ recording: true });
        commit([ROADMAP_PATH], `docs: roadmap change before phase ${n}`);
        recordBranch(n, {
          id, branch: roadmapBranch(id), agent: "chief", model: chiefModel, where: `Roadmap changed before phase ${n} (${id}, run ${getRun().id}).`,
          log: [`- ${id}, roadmap changed: ${oneLine(report.detail, 500) || "no reason given"}`, ...report.log.map((l) => `- ${l}`)],
        });
        save({ restructured: true, current: { ...getRun().current, recorded: true } });
        return mergeRoadmap(n, id);
      }
    }

    if (report?.kind === "GO") {
      // First of all, so that no later run pays for it again. A manager session from before this GO knows another brief.
      savePhase(n, { go: "new", brief: report.brief, log: report.log, manager: null });
      save({ restructured: false });
    }
    const left = dropRoadmap(id);
    if (left.stop) return left;
    if (report?.kind === "GO") return { go: true };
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
    const todo = part(`P${n}-todo`, getRun().current.todo ?? "");
    const drafts = draftFiles();
    const fresh = [
      `Plan phase ${n}.`,
      `You are on branch task/P${n}-plan.`,
      ...(brief ? [`The chief's brief:\n${part(`P${n}-brief`, brief)}`] : []),
      ...settled(n),
      ...(drafts.length ? [`An earlier session already wrote these files; continue from them: ${drafts.join(", ")}`] : []),
      ...(todo ? [todo] : []),
    ].join("\n");
    const goOn = [`Continue planning phase ${n} from what is on branch task/P${n}-plan; read its section in docs/roadmap.md again.`, ...settled(n)].join("\n");
    const r = await ask(
      {
        task: `P${n}`, step: "manager", phase: "implement", role: "manager", systemText: MANAGER, model: managerModel, allow: PLAN_PATHS,
        resume: manager ?? undefined,
        prompt: manager ? todo || goOn : fresh,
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

  /** The memory bank has a problem that no session here can fix: { stop }, else null. */
  const memoryStop = (branch, problems) =>
    problems.length ? { stop: `memory lint fails on ${branch}: ${oneLine(problems.join("; "), 500)}; fix it on that branch, then start darkforge run --all again` } : null;

  /** { ok: true }, the problems of the plan as { first, text }, { stop }, or null when the phase was set aside. */
  async function checkPlan(n) {
    const found = planProblems(root, n, startCommit());
    if (found.length) return { first: found[0], text: found.join("\n") };
    const memory = memoryStop(`task/P${n}-plan`, memoryProblems(root, n));
    if (memory) return memory;
    // The result of a check that an interrupted run had finished, when the plan is still the one that was checked.
    const { checked } = getRun().current;
    if (checked && !dirty(...PLAN_PATHS) && git1(["diff", "--quiet", checked.at, "HEAD", "--", ...PLAN_PATHS]).code === 0) return checked.result;
    const assumptions = getRun().current.assumptions ?? [];
    handoff("manager", "plan-checker", "code", `plan phase ${n}`, `P${n}`);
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
    if (report.approved) handoff("plan-checker", "manager", "gate", "approved", `P${n}`);
    else handoff("plan-checker", "manager", "fix", `${report.blocking.length} problems`, `P${n}`);
    const result = report.approved ? { ok: true } : { first: report.blocking[0], text: report.text.trim() };
    cur({ checked: { at: head(), result } });
    return result;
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
    cur({ step: "manager", round, todo, checked: null });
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
    if (phase(n).go === "new") savePhase(n, { go: true });
    while (getRun().current.step !== "finish") {
      if (getRun().current.step === "manager") {
        // Before a session is paid for. Rule 5 is about plans, which a draft on this branch may have changed.
        const memory = memoryStop(branch, memoryProblems(root, n).filter((p) => !p.endsWith("(rule 5)")));
        if (memory) return memory;
        const m = await manage(n);
        if (!m) return {};
        cur({ step: "check", assumptions: m.assumptions, todo: null });
      }
      let found = await checkPlan(n);
      if (!found) return {};
      if (found.stop) return found;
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
    if (phase(n).go !== "new" && !(phase(n).go && started)) {
      const r = await startPhase(n);
      if (!r.go) return r;
    }
    return writePlan(n, null);
  }

  return {
    planPhase,
    decide,
    ...reviewSteps({
      ctx, ask, part, askPhase, decide, settled, finishStep, recordBranch, memoryStop, commit, phase, savePhase, cur, startCommit,
      managerText: MANAGER, chiefText: `${CHIEF_ROLE} docs/spec.md is locked. ${NEVER} The owner's answers are in memory-bank/decisions.md.`, managerModel, chiefModel,
    }),
  };
}
