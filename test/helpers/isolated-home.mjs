// The account-wide quota file lives under DARKFORGE_HOME (scripts/lib/accountquota.mjs). Importing this gives the
// test file an empty home of its own, so collect() never reads the owner's real ~/.darkforge/quota.json.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "df home "));
process.env.DARKFORGE_HOME = HOME;
export const ACCOUNT_QUOTA = path.join(HOME, ".darkforge", "quota.json");
