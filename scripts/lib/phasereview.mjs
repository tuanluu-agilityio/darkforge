// The review of a phase in df run --all, on task/P<n>R*-review: reviewer, verifier, chief; then the verdict, by Node.
import fs from "node:fs";
import path from "node:path";
import { phasePlans } from "./dashboard.mjs";
import { readRecords } from "./ledger.mjs";
import { phaseTask, progressRows } from "./next.mjs";
import { PLAN_PATHS, memoryProblems, planProblems, taskBranches } from "./plancheck.mjs";
import { readProject } from "./project.mjs";
import { appendBacklog } from "./runmemory.mjs";
import { archivePhase, tickChecklist, writeHandoff } from "./projectmemory.mjs";
import { approvedBlocking, parseChecks, parseChief, parseManager, parseReviewReport, UNCLEAR } from "./report.mjs";
import { oneLine } from "./sessionlimits.mjs";

const TESTING = "docs/testing/";
const evidenceFile = (n) => `${TESTING}phase-${n}-acceptance.md`;
const LOOK = "the owner checks why the session cannot finish";
/** What a review changes itself; any other change means other code than the one reviewed. */
const RECORDS = ["memory-bank", "docs/plans", "docs/tasks", "docs/testing", "docs/roadmap.md"];
/** Manifest and lock files of the common package managers, by file name. */
const DEPENDENCIES = new RegExp(
  `^(${[
    "package(-lock)?\\.json", "npm-shrinkwrap\\.json", "yarn\\.lock", "pnpm-(lock|workspace)\\.yaml", "bun\\.lockb?", "deno\\.(jsonc?|lock)",
    "requirements.*\\.(txt|in)", "pyproject\\.toml", "poetry\\.lock", "uv\\.lock", "Pipfile(\\.lock)?", "setup\\.(py|cfg)", "environment\\.ya?ml",
    "Cargo\\.(toml|lock)", "go\\.(mod|sum)", "Gemfile(\\.lock)?", ".*\\.gemspec", "composer\\.(json|lock)", "pom\\.xml", "(build|settings)\\.gradle(\\.kts)?", "gradle\\.lockfile", "libs\\.versions\\.toml",
    ".*\\.(cs|fs|vb)proj", "packages\\.(lock\\.json|config)", "Directory\\.Packages\\.props", "Package\\.(swift|resolved)", "Podfile(\\.lock)?", "pubspec\\.(yaml|lock)", "mix\\.(exs|lock)",
  ].join("|")})$`,
  "i",
);

const FORMATS = {
  review: "APPROVED or CHANGES REQUIRED, then each defect on its own line with `file:line` and `blocking` or `should-fix`",
  verify: "a line `CHECK <key> PASS|FAIL|NOT RUN - <evidence>`, and one such line for every other check",
  end: "CONTINUE (with a `## Handoff`), FIX (with every defect under `## Defects`) or NEEDS OWNER: <the question>, its options on the lines below",
  fix: "PLANNED: <plan file>, QUESTION: <question> or BLOCKED: <what is missing>",
};

const CHIEF_END = `At a phase end you judge whether the phase is finished, from the reports in the prompt. Change no file. Report in one of these forms, first line first:
CONTINUE
FIX
NEEDS OWNER: <the question>
<NEEDS OWNER only: its options and your reason, on the lines directly below, before any heading>
After the first line, in this order:
## Handoff
<CONTINUE only, at most 37 lines: what exists, the exact names of the interfaces later phases may use, conventions>
## Log
- <one line per judgment worth remembering in a later phase>
## Defects
- <one line per defect that must be fixed before the project goes on; none when there is none>
Defects is the last section: every line after it is read as a defect, and any defect there means FIX. A blocking line of the reviewer or a check that did not pass means FIX too, whatever you report. Name as defects also the security notes and dependencies that need a change. NEEDS OWNER is for what no change of the code can settle, such as a check that cannot run on this machine.`;

// ---------- what the phase is measured by ----------

const isReviewed = (rows, n) => [...rows].some(([id, r]) => new RegExp(`^P${n}R\\d*$`, "i").test(id) && r.status === "done");

const scopeOf = (project, n) => {
  const scope = project?.roadmap.find((p) => p.n === n)?.scope ?? [];
  return project?.spec.requirements.filter((r) => scope.includes(r.id)) ?? [];
};
const autoChecks = (project, n) => scopeOf(project, n).flatMap((r) => r.auto.map((check, i) => ({ key: `${r.id}.${i + 1}`, check })));

/** The spec's auto checks for the Scope of phase n, then those of every other reviewed phase: [{ key: "R1.1", check }]. */
export function phaseChecks(root, n) {
  const project = readProject(root);
  const rows = progressRows(root);
  const others = (project?.roadmap ?? []).map((p) => p.n).filter((k) => k !== n && isReviewed(rows, k));
  return [n, ...others].flatMap((k) => autoChecks(project, k));
}

/** Ledger tokens of phase n: its planning, its tasks and its reviews. */
export function phaseTokens(root, n) {
  const ids = new Set(phasePlans(root).filter((p) => p.n === n).flatMap((p) => p.tasks.map((t) => t.id)));
  const step = new RegExp(`^P${n}(R\\d*)?$`, "i");
  return readRecords(root).reduce((sum, r) => sum + ((ids.has(r.task) || step.test(r.task ?? "")) && Number.isFinite(r.tokens) ? r.tokens : 0), 0);
}

/** What the token figures in a chief prompt count, as Estimates do: the ledger total of every kind. */
export const TOKENS_COUNT = "all tokens the ledger counts: input, output, cache writes and cache reads, which are most of them; an Estimate counts the same";

const tokensText = (root, project, n) => `${phaseTokens(root, n)}, estimate ${project?.roadmap.find((p) => p.n === n)?.estimate ?? "none"}`;

/** The run summary's part on the phases that were reviewed (run.phases[n].result): lines, [] when there is none. */
export function phaseSections(root, run) {
  const results = Object.entries(run.phases ?? {}).filter(([, p]) => p?.result);
  if (!results.length) return [];
  const project = readProject(root);
  const decisions = fs.readFileSync(path.join(root, "memory-bank", "decisions.md"), "utf8").split(/\r?\n/).map((l) => l.split("|").map((c) => c.trim()));
  const out = ["", "## Phases"];
  for (const [key, { result }] of results) {
    const n = Number(key);
    const sources = [`P${n}`, ...phasePlans(root).filter((p) => p.n === n).flatMap((p) => p.tasks.map((t) => t.id))];
    const pending = decisions.filter((c) => c[3]?.startsWith("(auto, pending owner)") && sources.includes(c.at(-2))).map((c) => c[1]);
    const manual = scopeOf(project, n).flatMap((r) => r.manual.map((check) => `  - ${r.id}: ${check}`));
    out.push("", `### Phase ${n}: ${project?.roadmap.find((p) => p.n === n)?.name ?? "-"}: ${result.verdict} (${result.id})`, "");
    out.push(`- Evidence: ${result.evidence}`);
    out.push(...(manual.length ? ["- For you to check:", ...manual] : ["- For you to check: nothing"]));
    out.push(`- Decisions waiting for you: ${pending.join(", ") || "none"}`, `- Tokens: ${tokensText(root, project, n)}`);
  }
  return out;
}

// ---------- the review ----------

/**
 * `shared`, from projectSteps: ctx and its helpers. Returns reviewPhase(n, id, carry) and reviewsLanded(), for the base.
 *
 * run.current: step (review, verify, end, fix, finish), the commit the review began `at`, and what is finished:
 * base, report, blocking, shouldFix of the reviewer; failed of the verifier; verdict, defects, question, handoff, log of the phase end; written, retried, open,
 * todo of the fix tasks; before (the commit the records were written on) and recorded.
 * run.phases[n]: review (a run.current that was set aside with a question); failed (ids of the
 * reviews that did not pass since the owner was last asked); owed (a question to ask once the review has merged); tasks
 * { id: { rounds, escalate (with how the security review ended) } }, from run.mjs; passed (the owner is
 * still to be told that the phase is reviewed); result { id, verdict, evidence }, for the summary.
 */
export function reviewSteps(shared) {
  const { ctx, ask, part, askPhase, decide, settled, finishStep, recordBranch, memoryStop, commit, phase, savePhase, cur, startCommit, managerText, chiefText, managerModel, chiefModel } = shared;
  const { root, config, getRun, save, git1 } = ctx;
  const head = () => git1(["rev-parse", "HEAD"]).stdout.trim();
  const handoff = (from, to, kind, label, task) => ctx.handoff?.(from, to, kind, label, task);
  const planOf = (n) => phasePlans(root).find((p) => p.n === n);

  /** Set the phase aside with a question; after the answer the review goes on from run.current with `patch`. */
  function setAside(n, reason, condition, patch = {}) {
    savePhase(n, { review: { ...getRun().current, ...patch } });
    askPhase(n, reason, condition);
    return {};
  }

  /**
   * The commit that landed the plan of phase n: the newest on the first-parent line that added its P<n> row, which
   * reaches the base only with the plan, whatever the merge method.
   */
  function landingCommit(n) {
    const row = `^\\|[ \t]*P${n}[ \t]*\\|`;
    const log = git1(["-c", "log.showRoot=true", "log", "--first-parent", "-m", "--format=%H", "--pickaxe-regex", `-S${row}`, "HEAD", "--", "memory-bank/progress.md"]);
    const commits = log.stdout.split(/\r?\n/).filter(Boolean);
    return commits.find((c) => new RegExp(row, "m").test(git1(["show", `${c}:memory-bank/progress.md`]).stdout)) ?? null;
  }

  async function review(n, id) {
    const base = landingCommit(n);
    if (!base) return setAside(n, `the commit that landed the plan of phase ${n} is not in the git history`, `the history has the commit that added the P${n} row to memory-bank/progress.md`);
    const plan = planOf(n);
    // The located blocking lines of a report that was asked about again.
    let asked = [];
    const r = await ask(
      {
        task: id, step: "review", phase: "review", role: "security-reviewer", agent: "security-reviewer", model: managerModel, readOnly: true,
        prompt: [
          `Read-only whole-phase review of phase ${n}. Plan: ${plan.file}. Packages: docs/tasks/ ${plan.tasks.map((t) => t.id).join(", ")}. Base ref: ${base}. Report APPROVED or CHANGES REQUIRED with file:line defects. Check: interface contracts that drifted between tasks; constraint bypasses (${config.constraintsPath}); Review Focus items without a test that proves them; claims in docs or reports not backed by a test or command output; security across tasks (untrusted input reaching a shell, SQL or file-path sink in another task's code, authorization gaps between tasks, secrets in the diff). Do not edit files. Run the gate once; its result is your last line.`,
          ...settled(n),
        ].join("\n"),
      },
      (text, { last }) => {
        const x = parseReviewReport(text);
        if (UNCLEAR.includes(x.blocking[0])) return null;
        if (!x.approved && !x.conflict) return { ...x, text };
        const { sure, loose } = approvedBlocking(text, config.gate.successMarker);
        if (!loose.length || last) {
          // A clean APPROVED to the retry withdraws every line it listed; any other answer leaves the located ones counted.
          const blocking = [...sure, ...loose];
          return { ...x, blocking: blocking.length ? [...new Set([...asked, ...blocking])] : [], text };
        }
        asked = sure;
        return {
          retry: `Your report starts with APPROVED but uses the word blocking:\n${part(`${id}-blocking`, [...sure, ...loose].join("\n"))}\nIf none of these lines is blocking, report APPROVED without the word blocking; otherwise report CHANGES REQUIRED, each defect with file:line. Keep the rest of the report; do not review again.`,
        };
      },
      FORMATS.review,
    );
    if (!r) return setAside(n, `the reviewer of phase ${n} timed out or gave no usable report, twice`, LOOK);
    if (r.blocking.length) handoff("phase-reviewer", "chief", "fix", `${r.blocking.length} blocking`, id);
    else handoff("phase-reviewer", "chief", "code", `phase ${n} reviewed`, id);
    cur({ step: "verify", base, report: r.text.trim(), blocking: r.blocking, shouldFix: r.shouldFix });
    return null;
  }

  /** Paths outside docs/testing that a verifier changed, also in commits that took the change back: "a, b and 3 more", or "". */
  function changedOutside(undone) {
    const inCommits = (ref) => {
      const log = git1(["log", "-m", "--format=", "--name-only", "--no-renames", "-z", ref, "--not", "HEAD"]);
      return log.code === 0 ? log.stdout.split("\0").map((p) => p.trim()) : [`unknown files in ${ref}`];
    };
    const all = undone.flatMap((c) => [...c.paths, ...(c.commits ?? []).flatMap(inCommits)]).filter((p) => p && !p.startsWith(TESTING));
    const paths = [...new Set(all)].sort();
    return `${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ` and ${paths.length - 10} more` : ""}`;
  }

  async function verify(n, id) {
    const checks = phaseChecks(root, n);
    const keys = checks.map((c) => c.key);
    const evidence = evidenceFile(n);
    /** The file of an earlier review, or of a run on changed code, is no evidence. */
    const dropEvidence = () => {
      fs.rmSync(path.join(root, evidence), { recursive: true, force: true, maxRetries: 3 });
      commit([TESTING], `docs: phase ${n} is verified again`);
    };
    dropEvidence();
    const r = await ask(
      {
        task: id, step: "verify", phase: "review", role: "verifier", agent: "verifier", model: config.routing.low.implementer.model, allow: [TESTING],
        prompt: [
          `Run the acceptance checks of phase ${n} and of the phases reviewed before it:`,
          part(`${id}-checks`, checks.map((c) => `${c.key}: ${c.check}`).join("\n")),
          `Record the raw output in ${evidence} (replace what is there; no secrets). Change nothing else. Do not commit, and run no other git command that changes anything.`,
          "Nobody can be asked: a check that cannot run here is NOT RUN. The owner's answers in memory-bank/decisions.md may say how to run a check; they never turn a failure into a pass.",
          "Report one line per check, outside code fences: CHECK <key> PASS|FAIL|NOT RUN - <evidence>",
        ].join("\n"),
        // What a session stopped by the usage limit wrote is no evidence for the next one's report.
        lead: () => {
          dropEvidence();
          return "An earlier session stopped at a usage limit; its evidence was removed: run every check.";
        },
        redo: (undone) => {
          const what = changedOutside(undone);
          if (!what) return null;
          dropEvidence();
          return `Your changes outside ${TESTING} (${what}) were undone, so your results do not count: run the checks again on the code as it is. Change and commit nothing, write ${evidence} again (it was removed), then report one line per check: CHECK <key> PASS|FAIL|NOT RUN - <evidence>`;
        },
      },
      (text, { last, undone }) => {
        const what = last ? changedOutside(undone) : "";
        if (what) return { changed: `running the checks changes ${what}; results not counted` };
        const x = parseChecks(text, keys);
        return x.failed.filter((f) => f.why === "not reported").length === keys.length || !fs.existsSync(path.join(root, evidence)) ? null : x;
      },
      FORMATS.verify,
    );
    commit([TESTING], `docs: phase ${n} acceptance evidence`);
    if (!r) return setAside(n, `the verifier of phase ${n} timed out or left no usable report and evidence, twice`, LOOK);
    const total = keys.length;
    handoff("verifier", "chief", "gate", `${r.changed ? 0 : Math.max(0, total - r.failed.length)}/${total} checks`, id);
    const text = (key) => checks.find((c) => c.key === key).check;
    cur({ step: "end", failed: r.changed ? [r.changed] : r.failed.map((f) => `check ${f.key} (${text(f.key)}) did not pass: ${oneLine(f.why, 300)}`) });
    return null;
  }

  /** The chief's judgment, and the verdict: CONTINUE only when nobody has a defect left. */
  async function end(n, id) {
    const { base, report, blocking, failed } = getRun().current;
    const found = [...blocking, ...failed];
    const noted = phase(n).tasks ?? {};
    const ids = planOf(n).tasks.map((t) => t.id);
    const notes = ids.filter((t) => noted[t]?.escalate).map((t) => `${t}: ${noted[t].escalate}`);
    const changed = git1(["diff", "--name-only", "--no-renames", "-z", base, "HEAD"]).stdout.split("\0").filter((p) => DEPENDENCIES.test(path.posix.basename(p)));
    let unclear = `the chief gave no readable report at the end of phase ${n}`;
    let noHandoff = false;
    const r = await ask(
      {
        task: id, step: "end", phase: "orchestrator", role: "chief", systemText: `${chiefText}\n${CHIEF_END}`, model: chiefModel, readOnly: true,
        prompt: [
          `Phase end: phase ${n}. Its section in docs/roadmap.md has the goal; your log is memory-bank/chief.md.`,
          ...settled(n),
          `Tokens: ${tokensText(root, readProject(root), n)} (${TOKENS_COUNT}).`,
          `Fix rounds per task: ${ids.map((t) => `${t}: ${noted[t]?.rounds ?? "unknown"}`).join(", ")}.`,
          `Security notes of the task reviewers: ${part(`${id}-notes`, notes.join("; ")) || "none"}.`,
          `Manifest and lock files changed since ${base}: ${part(`${id}-dependencies`, changed.join(", ")) || "none"}.`,
          `Acceptance checks (evidence: ${evidenceFile(n)}): ${failed.length ? `\n${part(`${id}-failed`, failed.join("\n"))}` : "all passed"}`,
          `The phase reviewer's report:\n${part(`${id}-report`, report)}`,
          `First line of your report: ${FORMATS.end}.`,
        ].join("\n"),
      },
      (text) => {
        const x = parseChief(text, ["CONTINUE", "FIX", "NEEDS OWNER"]);
        if (x.kind === "unknown") return null;
        const clean = !x.defects.length && !found.length;
        if (x.kind === "FIX" && clean) {
          unclear = `the chief wants a fix of phase ${n} and names no defect: ${x.detail || "no reason given"}`;
          return null;
        }
        // Asked for once; a missing handoff alone does not hold the phase up.
        if (x.kind === "CONTINUE" && clean && !x.handoff && !noHandoff) {
          noHandoff = true;
          return null;
        }
        return x;
      },
      FORMATS.end,
    );
    const defects = [...found, ...(r?.defects ?? [])];
    let verdict = r?.kind ?? "NEEDS OWNER";
    if (verdict === "CONTINUE" && defects.length) verdict = "FIX";
    let question = null;
    if (verdict === "NEEDS OWNER") {
      question = `${r ? r.detail || `the chief needs the owner for phase ${n} and gave no question` : unclear}${defects.length ? `; open defects: ${defects.join("; ")}` : ""}`;
    }
    if (verdict === "FIX") {
      const reviews = [...new Set([...(phase(n).failed ?? []), id])];
      savePhase(n, { failed: reviews });
      if (reviews.length >= config.run.maxPhaseReviews) {
        verdict = "NEEDS OWNER";
        question = `phase ${n} is not finished after ${reviews.length} reviews; open defects: ${defects.join("; ")}`;
      }
    }
    const log = [`- ${id}: ${verdict}${defects.length ? `, ${defects.length} open: ${oneLine(defects[0])}` : ""}`, ...(r?.log ?? []).map((l) => `- ${l}`)];
    cur({ step: verdict === "FIX" ? "fix" : "finish", verdict, defects, question, handoff: r?.handoff ?? "", log });
    return null;
  }

  // ---------- FIX: the manager writes the fix tasks ----------

  /** Why the fix tasks cannot be run; every task of the phase was done when its review began. */
  function fixProblems(n) {
    const problems = planProblems(root, n, startCommit());
    if (problems.length) return problems;
    const plan = planOf(n);
    const rows = progressRows(root);
    const branches = taskBranches(root);
    const used = plan.tasks.filter((t) => rows.get(t.id)?.status !== "done" && branches.some((b) => b.startsWith(`task/${t.id}-`)));
    if (used.length) return used.map((t) => `${plan.file}: task ${t.id}: the id was used before; take the next free number`);
    return phaseTask(root, plan).kind === "task" ? [] : [`${plan.file}: no open task that can start; add a row and a package for each defect`];
  }

  async function fixSession(n, id) {
    const { manager } = phase(n);
    const { defects } = getRun().current;
    const todo = part(`${id}-todo`, getRun().current.todo ?? "");
    const order = [
      `The review ${id} of phase ${n} found defects. You are on branch task/${id}-review. Write one fix task per defect: a row in the table under "## Tasks" of ${planOf(n).file}, with the next free number, and a package. The rows that are there stay; go on from fix tasks that an earlier session wrote. Plan nothing else. The defects:`,
      part(`${id}-defects`, defects.map((d) => `- ${d}`).join("\n")),
      ...settled(n),
    ].join("\n");
    const r = await ask(
      {
        task: id, step: "fix", phase: "fix", role: "manager", systemText: managerText, model: managerModel, allow: PLAN_PATHS,
        resume: manager ?? undefined,
        prompt: manager && todo ? todo : [order, ...(todo ? [todo] : [])].join("\n"),
        fresh: [order, ...(todo ? [todo] : [])].join("\n"),
        keep: (s) => savePhase(n, { manager: s ?? null }),
      },
      (text) => {
        const m = parseManager(text);
        return m.kind === "unknown" ? null : m;
      },
      FORMATS.fix,
    );
    if (!r) savePhase(n, { manager: null });
    return r;
  }

  async function fix(n, id) {
    const again = { written: false, retried: false, open: null, todo: null };
    for (;;) {
      const c = getRun().current;
      if (c.written) {
        const problems = fixProblems(n);
        if (!problems.length) {
          const memory = memoryStop(`task/${id}-review`, memoryProblems(root, n));
          if (!memory) cur({ step: "finish" });
          return memory;
        }
        if (c.retried) return setAside(n, `the fix tasks of phase ${n} cannot be run: ${problems.join("; ")}`, "the owner says how to go on with them", again);
        cur({ written: false, retried: true, todo: `Fix these problems of the plan, then report again:\n${problems.join("\n")}` });
      }
      if (!getRun().current.open) {
        const r = await fixSession(n, id);
        if (!r) return setAside(n, `the manager of phase ${n} gave no readable report about the fix tasks`, LOOK, again);
        if (r.kind === "planned") {
          cur({ written: true, todo: null });
          continue;
        }
        cur({ open: r.detail || `the manager of phase ${n} reported ${r.kind.toUpperCase()} without saying what is missing` });
      }
      // decide sets the phase aside itself when the question goes to the owner.
      savePhase(n, { review: { ...getRun().current, ...again } });
      const d = await decide(n, getRun().current.open);
      if (!d) return {};
      savePhase(n, { review: null });
      cur({ open: null, todo: `Decision ${d.id}: ${d.choice}. It is in memory-bank/decisions.md. Continue with the fix tasks.` });
    }
  }

  // ---------- records and merge ----------

  const all = [...PLAN_PATHS, "memory-bank"];

  function record(n, id) {
    const { verdict, shouldFix, handoff, question, log } = getRun().current;
    const done = verdict === "CONTINUE";
    if (done) {
      tickChecklist(root, n, `${id}, ${evidenceFile(n)}`);
      writeHandoff(root, n, handoff || "The chief left no handoff.");
    }
    appendBacklog(root, shouldFix.map((l) => `${l} (phase review ${id})`));
    recordBranch(n, {
      id, branch: `task/${id}-review`, agent: "security-reviewer", model: managerModel, status: done ? "done" : "changes required", log,
      where: `Phase ${n} ${done ? "reviewed" : "reviewed, not finished"} (${id}, run ${getRun().id}).`,
    });
    if (done) archivePhase(root, n);
    commit(all, `docs: phase ${n} review`);
    savePhase(n, { result: { id, verdict: done ? "reviewed" : "changes required", evidence: evidenceFile(n) }, owed: question, passed: done });
  }

  /** Put plans and memory bank back as they were before record(), in a new commit. */
  function takeBack(id, before) {
    commit(all, `docs: ${id} records`);
    const r = git1(["restore", `--source=${before}`, "--staged", "--worktree", "--", "memory-bank", "docs/plans"]);
    if (r.code !== 0) throw new Error(`git restore failed: ${oneLine(r.stderr)}`);
    commit(all, `docs: take back the records of ${id}`);
    cur({ before: null, recorded: false });
  }

  /** Ask what the last review left for the owner, now that it has merged. */
  function askOwed(n) {
    askPhase(n, phase(n).owed);
    savePhase(n, { owed: null });
    return {};
  }

  async function finish(n, id) {
    if (!getRun().current.recorded) {
      // The engine died while it wrote the records.
      if (getRun().current.before) takeBack(id, getRun().current.before);
      ctx.checkpoint();
      commit(all, `docs: phase ${n} review`);
      cur({ before: head() });
      record(n, id);
      cur({ recorded: true });
    }
    // The wait for a PR changes run.current.
    const { verdict, before } = getRun().current;
    const f = await finishStep(id, `Phase ${n} review`, `task/${id}-review`);
    if (f.stop) return f;
    if (f.refused) {
      // Without its records the review can be finished later, or done again when the code has changed by then.
      takeBack(id, before);
      savePhase(n, { owed: null, result: { ...phase(n).result, verdict: "review not merged" } });
      return setAside(n, `the review of phase ${n} could not be merged: ${f.refused}`, "the owner resolves what is named here", verdict === "FIX" ? { step: "fix", written: true, retried: false } : {});
    }
    return verdict === "NEEDS OWNER" ? askOwed(n) : {};
  }

  /** Passed reviews that have merged by now, in this run or, after a stop or crash, in an earlier one. */
  function reviewsLanded() {
    const passed = Object.keys(getRun().phases).filter((n) => phase(n).passed);
    if (!passed.length) return;
    const rows = progressRows(root);
    for (const n of passed.filter((k) => isReviewed(rows, k))) {
      savePhase(n, { failed: [], passed: false });
      ctx.note("darkforge run", `phase ${n} reviewed`);
    }
  }

  // ---------- the step ----------

  /** The review that was set aside under this id, when its branch is still there. */
  const keptReview = (n, id) => {
    const r = phase(n).review;
    return r?.task === id && git1(["rev-parse", "--verify", "-q", `refs/heads/task/${id}-review`]).code === 0 ? r : null;
  };
  const codeChanged = (since) => !since || git1(["diff", "--quiet", since, "HEAD", "--", ".", ...RECORDS.map((p) => `:(exclude)${p}`)]).code !== 0;
  const hasRow = (ref, id) => new RegExp(`^\\|\\s*${id}\\s*\\|`, "m").test(git1(["show", `${ref}:memory-bank/progress.md`]).stdout);

  async function reviewPhase(n, id, carry) {
    const branch = `task/${id}-review`;
    const start = { kind: "review", phase: n, task: id, step: "review" };
    if (carry) {
      // Its branch was merged by hand: the id is used, so the loop gives the next review a new one.
      if (carry.step !== "finish" && hasRow(ctx.base, id)) return {};
    } else {
      if (phase(n).owed) return askOwed(n);
      if (!autoChecks(readProject(root), n).length) {
        askPhase(n, `phase ${n} has no auto check in its Scope, so nothing can show that it is finished`, `the owner puts a requirement in the Scope of phase ${n} in docs/roadmap.md, or removes the phase`);
        return {};
      }
      const kept = keptReview(n, id);
      // The owner gave its PR up: the phase reads as reviewed and archived there.
      if (!kept && hasRow(`refs/heads/${branch}`, id)) {
        askPhase(n, `${branch} has the records of a review that was not merged`, `the owner merges ${branch}, or deletes it for a new review`);
        return {};
      }
      save({ current: kept ?? start });
    }
    const opened = ctx.openBranch(id, "review");
    if (!opened.ok && !opened.condition) {
      if (!carry) save({ current: null });
      return { stop: `cannot start ${branch}: ${oneLine(opened.message, 500)}` };
    }
    if (!opened.ok) return setAside(n, opened.message, opened.condition);
    const { at, verdict, before } = getRun().current;
    // Fix tasks are still needed; any other result, of a set-aside or an interrupted review, is about the code as it was.
    if (verdict !== "FIX" && codeChanged(at)) {
      if (before) {
        takeBack(id, before);
        savePhase(n, { owed: null, result: null });
      }
      save({ current: { ...start, at: head() } });
    }
    if (phase(n).review) savePhase(n, { review: null });

    const { step } = getRun().current;
    if (step !== "finish") {
      // Before a session is paid for. Rule 5 is about plans, which a draft of fix tasks may have changed.
      const memory = memoryStop(branch, memoryProblems(root, n).filter((p) => step !== "fix" || !p.endsWith("(rule 5)")));
      if (memory) return memory;
    }
    const steps = { review, verify, end, fix };
    while (getRun().current.step !== "finish") {
      const ended = await steps[getRun().current.step](n, id);
      if (ended) return ended;
    }
    return finish(n, id);
  }

  return { reviewPhase, reviewsLanded };
}
