// Guard for df run sessions (DARKFORGE_RUN_ID set): a second layer behind the --settings deny rules,
// which do not catch indirect reads such as `node -e "readFileSync('.env')"`. Text matching only: it
// raises the bar, it is not a sandbox.

const SECRET_NAME = [/^\.env(\..*)?$/i, /\.pem$/i, /\.key$/i, /^id_rsa/i, /^id_ed25519/i, /^credentials/i, /\.p12$/i];

const SECRET_IN_COMMAND = [
  [/(?<![\w$])\.env\b/i, ".env file"],
  [/[\w-]\.pem\b/i, ".pem file"],
  [/[\w-]\.key(?=$|[\s"'`|&])/i, ".key file"],
  [/(?<![\w])id_(rsa|ed25519)\b/i, "SSH private key"],
  [/(?<![\w])credentials\b/i, "credentials file"],
  [/[\w-]\.p12\b/i, ".p12 file"],
];

const COMMAND_DENY = [
  // `git push`, also with options before the subcommand (`git -C . push`, `git --no-pager push`)
  [/(^|[\s;&|(`])git\b[^;&|\n]*?\s(push)\b/i, "git push (Node pushes, with push permission)"],
  [/(^|[\s;&|(`])gh\s/i, "gh (Node opens and merges PRs)"],
  [/(^|[\s;&|(`])npm\s+publish\b/i, "npm publish"],
];

const basename = (p) => String(p).split(/[\\/]/).filter(Boolean).at(-1) ?? "";

/** Glob (only * and **) to a RegExp over forward-slash paths; matches a path or any suffix of it. */
export function globRe(glob) {
  const g = String(glob).replace(/\\/g, "/");
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") {
      re += ".*";
      i++;
      if (g[i + 1] === "/") i++;
    } else if (c === "*") re += "[^/]*";
    else re += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`(^|/)${re}$`);
}

function secretPath(p, config) {
  if (typeof p !== "string" || p === "") return null;
  const name = basename(p.replace(/\*+/g, "x"));
  if (SECRET_NAME.some((re) => re.test(name))) return `secret file ${name}`;
  const norm = p.replace(/\\/g, "/");
  for (const g of config?.run?.denyRead ?? []) if (globRe(g).test(norm)) return `path denied by run.denyRead (${g})`;
  return null;
}

/** { allow: true } or { allow: false, reason }. Only active in run sessions. */
export function guardRunTool(input, env, config) {
  if (typeof env?.DARKFORGE_RUN_ID !== "string" || env.DARKFORGE_RUN_ID === "") return { allow: true };
  const tool = input?.tool_name;
  const ti = input?.tool_input ?? {};
  const no = (why) => ({ allow: false, reason: `darkforge run: ${why} is not allowed in an unattended run session` });
  if (tool === "Bash" || tool === "PowerShell") {
    const cmd = typeof ti.command === "string" ? ti.command : "";
    for (const [re, what] of COMMAND_DENY) if (re.test(cmd)) return no(what);
    for (const [re, what] of SECRET_IN_COMMAND) if (re.test(cmd)) return no(`reading a ${what}`);
    return { allow: true };
  }
  if (["Read", "Edit", "Write", "Grep", "Glob"].includes(tool)) {
    const fields = tool === "Grep" ? [ti.path, ti.glob] : [ti.file_path, ti.path, tool === "Glob" ? ti.pattern : null];
    for (const f of fields) {
      const why = secretPath(f, config);
      if (why) return no(`access to a ${why}`);
    }
  }
  return { allow: true };
}
