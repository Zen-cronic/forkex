// The commit that a recording names: only one that is what ran.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export interface Source { commit: string | null; /** Only without a commit. */ why?: string }

/** Git writes it in cloud/commit as it makes an archive, and a checkout has none there. */
function archived(root: string): string | undefined {
  try { return /^[0-9a-f]{40}$/m.exec(readFileSync(join(root, "cloud/commit"), "utf8"))?.[0]; } catch { return undefined; }
}
export function commitOf(root: string, env: NodeJS.ProcessEnv = process.env): Source {
  const known = env["GITHUB_SHA"] ?? archived(root);
  if (known !== undefined) return { commit: known };
  // Set while a hook runs, they are of the repository that the hook is in.
  const own = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|PREFIX)$/.test(name)));
  const git = (...args: string[]): string => execFileSync("git", ["--no-optional-locks", ...args], { cwd: root, encoding: "utf8", env: own, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024 }).trim();
  try {
    if (realpathSync(git("rev-parse", "--show-toplevel")) === realpathSync(root)) {
      const commit = git("rev-parse", "--verify", "HEAD");
      return git("status", "--porcelain") === "" ? { commit } : { commit: null, why: "this checkout has changes that are not committed" };
    }
  } catch {}
  return { commit: null, why: "this is neither a checkout with a commit nor a copy from git archive" };
}

let own: Source | undefined;
/** Of this copy, as it was when it was first asked. */
export const source = (): Source => (own ??= commitOf(fileURLToPath(new URL("../..", import.meta.url))));
