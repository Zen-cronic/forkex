import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

test("the runner turns down a number it cannot run with, before it makes anything", () => {
  const main = new URL("../src/live/main.ts", import.meta.url).pathname;
  for (const [flag, args] of [
    ["--together", ["--kills", "--together", "0"]], ["--together", ["--matrix", "--together", "oops"]],
    ["--children", ["--kills", "--children", "0"]], ["--children", ["--matrix", "--children", "0"]], ["--children", ["--nested", "--children", "0"]],
    ["--children", ["--children", "4294967296"]], ["--children", ["--children", "1.5"]], ["--children", ["--children", ""]], ["--children", ["--children", " "]],
  ] as const) {
    // No path to npm and no server to reach: a run that got past the check could only fail in another way.
    const { status, stderr } = spawnSync(process.execPath, [main, ...args], { encoding: "utf8", env: { PATH: "" } });
    assert.notEqual(status, 0);
    assert.match(stderr, new RegExp(`Error: ${flag} takes a whole number`), args.join(" "));
  }
});

for (const [what, flag, unknown, known] of [
  ["an agent", "--agent", ["nobody", "Stock", "", "constructor"], ["stock", "forktallie"]],
  ["a capture point", "--checkpoint", ["nowhere", "Between", "", "constructor"], ["before", "between", "after", "inflight", "open"]],
] as const) {
  for (const value of unknown) {
    test(`the runner turns down ${what} called "${value}" before it makes anything, and lists the names it takes`, () => {
      const main = new URL("../src/live/main.ts", import.meta.url).pathname;
      // As above: a run that got past the check could only fail in another way, and could not list the names.
      const { status, stderr } = spawnSync(process.execPath, [main, flag, value], { encoding: "utf8", env: { PATH: "" }, timeout: 30_000 });
      assert.notEqual(status, 0);
      const said = /Error: ([\s\S]*?)(?:\n    at |$)/.exec(stderr)?.[1] ?? "";
      assert.ok(said.includes(flag), `the error names ${flag}; it starts: ${said.slice(0, 100)}`);
      for (const name of known) assert.match(said, new RegExp(`\\b${name}\\b`));
    });
  }
}

// F6: one run in a process of its own, against Virtax's fake control plane

const root = join(import.meta.dirname, "..");
const scratch = mkdtempSync(join(tmpdir(), "forktallie-live-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
// A copy of the project whose bundles are empty, as nothing here is built and no machine really runs them.
for (const part of ["src", "scripts", "test/live-runner.ts", "package.json"]) cpSync(join(root, part), join(scratch, part), { recursive: true });
symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"));
mkdirSync(join(scratch, "dist"));
for (const bundle of ["guest", "recorder"]) writeFileSync(join(scratch, "dist", `${bundle}.mjs`), "// nothing\n");

/** `said` is what the control plane had been asked since the capture when the run said "captured", or null if it never did. `asked` is all of it. */
interface Told { said: string[] | null; asked: string[]; failure: string | null }
const live = (agent: "stock" | "forktallie", copies: "copies work" | "copies fail"): Told => {
  const { status, stdout, stderr } = spawnSync(process.execPath, ["test/live-runner.ts", agent, "2", copies, "runs"], { cwd: scratch, encoding: "utf8", timeout: 60_000 });
  assert.equal(status, 0, stderr.slice(0, 300));
  return JSON.parse(stdout) as Told;
};
const times = (told: string[] | null, method: string): number | undefined => told?.filter((one) => one === method).length;

test("F6: a stock run says that its point is captured before any disk is copied", () => {
  const { said, asked } = live("stock", "copies work");
  assert.deepEqual([times(asked, "Disk.Copy"), times(asked, "Machine.Create")], [2, 2], "control: both forks were made");
  assert.ok(said, "it says so");
  assert.deepEqual([times(said, "Disk.Copy"), times(said, "Machine.Create")], [0, 0]);
  assert.ok(said.includes("Point.Ready"), "it has waited for the point");
});

test("F6: a stock run says that its point is captured also when a disk cannot be copied after it", () => {
  const { said, asked, failure } = live("stock", "copies fail");
  assert.ok(times(asked, "Disk.Copy")! > 0 && times(asked, "Machine.Create") === 0 && failure, "control: the copies failed");
  assert.ok(said, "it says so");
  assert.equal(times(said, "Disk.Copy"), 0);
});

test("F6: a run with the helper says it once its forks are made, as before", () => {
  const { said } = live("forktallie", "copies work");
  assert.deepEqual([times(said, "Disk.Copy"), times(said, "Machine.Create")], [2, 2]);
});
