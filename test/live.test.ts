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
