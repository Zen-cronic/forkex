// Y3: a recording names the commit it was made from, and only when what ran was that commit.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitOf } from "../src/live/commit.ts";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkex-commit-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const env = { PATH: process.env["PATH"]!, HOME: scratch, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
let made = 0;
function repository(fill: (folder: string) => void = (folder) => writeFileSync(join(folder, "file"), "one\n")) {
  const folder = join(scratch, `repository-${++made}`);
  mkdirSync(folder);
  const git = (...args: string[]): string => {
    const { status, stdout, stderr } = spawnSync("git", ["-c", "user.name=x", "-c", "user.email=x@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: folder, encoding: "utf8", env });
    assert.equal(status, 0, stderr);
    return stdout.trim();
  };
  fill(folder);
  git("init", "-q");
  writeFileSync(join(folder, ".gitignore"), "dist/\nruns/\nnode_modules\n");
  git("add", ".");
  git("commit", "-qm", "all");
  return { folder, git, head: git("rev-parse", "HEAD") };
}

test("a clean checkout names its commit, also with files that git ignores", () => {
  const { folder, head } = repository();
  mkdirSync(join(folder, "runs"));
  writeFileSync(join(folder, "runs/one"), "");
  assert.deepEqual(commitOf(folder, {}), { commit: head });
});

test("a checkout with a changed, staged or new file names none, and says why", () => {
  const changed = repository(), staged = repository(), fresh = repository();
  writeFileSync(join(changed.folder, "file"), "two\n");
  writeFileSync(join(staged.folder, "file"), "two\n");
  staged.git("add", ".");
  writeFileSync(join(fresh.folder, "new"), "");
  for (const { folder } of [changed, staged, fresh]) assert.deepEqual(commitOf(folder, {}), { commit: null, why: "this checkout has changes that are not committed" });
});

test("a folder without git, one inside somebody else's repository, and one before its first commit name none", () => {
  const none = join(scratch, "no-git"), { folder } = repository(), inside = join(folder, "dist"), empty = join(scratch, "empty");
  for (const each of [none, inside, empty]) mkdirSync(each);
  assert.equal(spawnSync("git", ["init", "-q", empty], { env }).status, 0);
  for (const each of [none, inside, empty]) assert.deepEqual(commitOf(each, {}), { commit: null, why: "this is neither a checkout with a commit nor a copy from git archive" });
});

test("what the environment says goes first, and git's own variables don't lead to another repository", () => {
  const one = repository(), other = repository((folder) => writeFileSync(join(folder, "file"), "other\n")), given = "c".repeat(40);
  writeFileSync(join(one.folder, "file"), "two\n");
  assert.deepEqual(commitOf(one.folder, { GITHUB_SHA: given }), { commit: given });
  Object.assign(process.env, { GIT_DIR: join(other.folder, ".git"), GIT_WORK_TREE: other.folder });
  try {
    assert.equal(commitOf(one.folder, {}).commit, null);
  } finally {
    for (const name of ["GIT_DIR", "GIT_WORK_TREE"]) delete process.env[name];
  }
});

test("the live runner says at its start that its recordings will name no commit, and only then", () => {
  const { folder } = repository((into) => { for (const each of ["src", "scripts", "package.json"]) cpSync(join(root, each), join(into, each), { recursive: true }); });
  symlinkSync(join(root, "node_modules"), join(folder, "node_modules"));
  // It goes no further than the build, which fails here.
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npm"), "#!/bin/sh\nexit 9\n", { mode: 0o755 });
  const said = (): string[] => spawnSync(process.execPath, ["--no-warnings", "src/live/main.ts"], { cwd: folder, encoding: "utf8", env: { ...env, PATH: `${bin}:${env.PATH}` } }).stderr.split("\n");
  assert.equal(said()[0], "building the programs that the machines will run");
  writeFileSync(join(folder, "src/new.ts"), "");
  assert.equal(said()[0], "building the programs that the machines will run. The recordings will name no commit: this checkout has changes that are not committed");
});
