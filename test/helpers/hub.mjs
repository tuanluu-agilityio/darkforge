// A project in PR flow without GitHub: a working repository, a bare remote and a fake `gh` that merges in a
// second clone, as GitHub does. Everything lives in one temp directory; only git and the gate really run.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setRunner } from "../../scripts/lib/exec.mjs";
import { applyInit } from "../../scripts/lib/init.mjs";

export function git(root, ...args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stdout}${r.stderr}`);
  return r.stdout.trim();
}

function identity(root) {
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "commit.gpgsign", "false");
}

const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

const planText = (tasks) =>
  "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n" +
  tasks.map((id) => `| ${id} | T${id} | none | low | builder/sonnet | reviewer/opus | works | t |\n`).join("");
const packageText = (id) => `# Task ${id}: T${id}\n\nAgent: builder · Model: sonnet · Branch: task/${id}-t${id} · Reviewer: reviewer/opus · Risk: low\n`;

/**
 * Options:
 * - tasks: ids of phase 1, without dependencies (packages docs/tasks/<id>-t<id>.md);
 * - squash: PRs are squash-merged (git.mergeMethod);
 * - queuePolls: after `gh pr merge` the PR reads as not merged for that many lookups (`gh pr view`,
 *   `gh pr list --state merged`); the next lookup finds it merged;
 * - config: merged over the project's config (`git` and `run` one level deep);
 * - files: { path: text }, written last, before the first commit.
 * Returns the working repository, `log` (every command line the code under test ran) and updateBranch(n), GitHub's
 * "Update branch" on an open PR: a merge of the base that only the remote branch has. Call resetRunner() after each test.
 */
export function hub(t, { tasks = ["001", "002"], squash = false, queuePolls = 0, config = {}, files = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "df hub "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = path.join(dir, "work");
  const remote = path.join(dir, "remote.git");
  const server = path.join(dir, "server");
  for (const [p, ...bare] of [[root], [remote, "--bare"]]) {
    fs.mkdirSync(p);
    git(p, "init", "-q", "--template=", ...bare);
    git(p, "symbolic-ref", "HEAD", "refs/heads/main");
  }
  identity(root);
  write(root, "check.js", 'console.log("ALL CHECKS PASSED")\n');
  applyInit(root, {
    config: {
      project: { name: "hub" },
      gate: { command: { windows: "node check.js", unix: "node check.js" } },
      ...config,
      git: { remote: "origin", prFlow: true, autoMerge: false, mergeMethod: squash ? "squash" : "merge", ...config.git },
      run: { allowPush: true, ...config.run },
    },
  });
  write(root, "docs/plans/phase-1-core.md", planText(tasks));
  for (const id of tasks) write(root, `docs/tasks/${id}-t${id}.md`, packageText(id));
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), "| P1 | task/P1-plan | orchestrator | - | done | - |\n");
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "origin", "main");
  git(root, "fetch", "-q", "origin");
  git(dir, "clone", "-q", "--template=", remote, server);
  identity(server);

  const log = [];
  const prs = []; // { n, branch, base, title, head, state: OPEN | QUEUED | MERGED, method, polls }
  const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
  const bad = (stderr) => ({ code: 1, stdout: "", stderr });

  /** Merge the PR on the remote, from the second clone. */
  function land(pr) {
    git(server, "fetch", "-q", "--prune", "origin");
    git(server, "checkout", "-q", "-B", pr.base, `origin/${pr.base}`);
    if (pr.method === "squash") {
      git(server, "merge", "-q", "--squash", pr.head);
      git(server, "commit", "-q", "--allow-empty", "-m", `${pr.title} (#${pr.n})`);
    } else git(server, "merge", "-q", "--no-ff", "-m", `Merge pull request #${pr.n} from ${pr.branch}`, pr.head);
    git(server, "push", "-q", "origin", pr.base);
    git(server, "push", "-q", "origin", "--delete", pr.branch);
    pr.state = "MERGED";
  }

  /** One lookup of a PR: a queued one lands once its polls are used up. */
  function look(pr) {
    if (pr.state === "QUEUED" && pr.polls-- <= 0) land(pr);
    return pr;
  }

  function gh(args) {
    const opt = (name) => args[args.indexOf(name) + 1];
    const what = args.slice(0, 2).join(" ");
    if (what === "pr list") {
      assert.equal(opt("--state"), "merged", "the fake gh lists merged PRs only");
      const found = prs.filter((p) => p.branch === opt("--head")).map(look).filter((p) => p.state === "MERGED");
      return ok(opt("--jq") === "length" ? `${found.length}\n` : found.map((p) => `${p.n} ${p.head}\n`).join(""));
    }
    if (what === "pr create") {
      const branch = opt("--head");
      const open = prs.find((p) => p.branch === branch && p.state !== "MERGED");
      if (open) return bad(`a pull request for branch "${branch}" already exists:\nhttps://github.com/o/r/pull/${open.n}\n`);
      prs.push({ n: String(prs.length + 1), branch, base: opt("--base"), title: opt("--title"), state: "OPEN" });
      return ok(`https://github.com/o/r/pull/${prs.length}\n`);
    }
    const pr = prs.find((p) => p.n === args[2]);
    if (what === "pr checks" && pr) return ok();
    if (what === "pr view" && pr) return ok(`${look(pr).state === "MERGED" ? "MERGED" : "OPEN"}\n`);
    if (what === "pr merge" && pr) {
      if (pr.state !== "OPEN") return bad(`pull request #${pr.n} is already ${pr.state === "MERGED" ? "merged" : "queued to merge"}`);
      const head = git(remote, "rev-parse", `refs/heads/${pr.branch}`);
      if (head !== opt("--match-head-commit")) return bad("head branch was modified");
      Object.assign(pr, { head, method: args.includes("--squash") ? "squash" : "merge", state: "QUEUED", polls: queuePolls });
      if (queuePolls === 0) land(pr);
      return ok();
    }
    return bad(`fake gh: unexpected ${args.join(" ")}`);
  }

  setRunner((cmd, args, opts = {}) => {
    log.push([cmd, ...args].join(" "));
    if (cmd === "gh") return gh(args);
    if (cmd !== "git" && !opts.shell) return { code: 127, stdout: "", stderr: `${cmd}: not available in this test` };
    const r = spawnSync(cmd, args, { cwd: opts.cwd, input: opts.input, env: opts.env, encoding: "utf8", shell: !!opts.shell, windowsHide: true });
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  });
  function updateBranch(n) {
    const pr = prs.find((p) => p.n === String(n));
    git(server, "fetch", "-q", "origin");
    git(server, "checkout", "-q", "--detach", pr.head);
    git(server, "commit", "-q", "--allow-empty", "-m", "base moved");
    git(server, "merge", "-q", "--no-ff", "-m", `Merge branch '${pr.base}' into ${pr.branch}`, `origin/${pr.base}`);
    pr.head = git(server, "rev-parse", "HEAD");
    git(server, "push", "-q", "origin", `HEAD:refs/heads/${pr.branch}`);
  }
  return { root, log, updateBranch };
}
