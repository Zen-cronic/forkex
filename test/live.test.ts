import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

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
