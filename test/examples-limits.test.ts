// The limit of the README's rollback.mjs, and what its report says of an agent that never called.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkex-limits-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const readme = readFileSync(join(root, "README.md"), "utf8"), [agent, rollback] = [...readme.matchAll(/```js\n(.*?)```/gs)].map(([, code]) => code!) as [string, string];
const once = (code: string, from: string, to: string): string => {
  assert.equal(code.split(from).length, 2, `the example has this once: ${from}`);
  return code.replace(from, () => to);
};

/** The example's `answers`, with a limit of 100 ms unless another is given, and a Virtax and a ledger that the test makes up. */
async function answers(get: () => Promise<{ phase: string }>, report: () => Promise<{ operations: object[] }>, limit = "100"): Promise<unknown> {
  const from = rollback.indexOf("const limit = "), to = rollback.indexOf("// The machine waits for");
  const lines = once(once(rollback.slice(from, to), "300_000", limit), "30_000", "100"), Made = Object.getPrototypeOf(async () => {}).constructor as new (...code: string[]) => (...values: unknown[]) => Promise<unknown>;
  // The timer of a signal keeps no process, and here nothing else does.
  const alive = setInterval(() => {}, 1_000);
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise((resolve) => { timer = setTimeout(() => resolve("it still waits"), 20_000); });
  try {
    return await Promise.race([late, new Made("machine", "run", "pause", `${lines}\nawait answers(1, { id: "mch_a" });\nreturn "answered";`)({ get }, { report }, (ms: number, value: unknown) => new Promise((resolve) => setTimeout(() => resolve(value), Math.min(ms, 100)))).catch(String)]);
  } finally { clearInterval(alive); clearTimeout(timer); }
}
const running = async () => ({ phase: "running" }), one = { operations: [{ outcome: "ok", response: "answer-1" }] };
const after300 = <Thing>(what: Thing) => (): Promise<Thing> => new Promise((resolve) => setTimeout(() => resolve(what), 300));

test("the wait for an answer ends with one that comes in time", async () => assert.equal(await answers(running, async () => one, "60_000"), "answered"));

test("an answer that comes after the limit is refused", async () => {
  assert.match(String(await answers(running, after300(one))), /^Error: Call 1 gave no answer ID, and mch_a is running/);
});

test("a Virtax that never answers doesn't hold the script", async () => {
  assert.match(String(await answers(() => new Promise(() => {}), async () => ({ operations: [] }))), /^Error: Call 1 gave no answer ID, and mch_a is unknown/);
});

test("the report of an agent that ends before its first call has the line that the README names", { timeout: 90_000 }, async () => {
  const folder = join(scratch, "play"), file = join(folder, "rollback.mjs"), waits = "await answers(1, current);";
  mkdirSync(join(folder, "node_modules"), { recursive: true });
  symlinkSync(join(root, "node_modules/virtax"), join(folder, "node_modules/virtax"));
  writeFileSync(join(folder, "forkex-0.1.0.tgz"), "");
  writeFileSync(join(folder, "agent.mjs"), "process.exit(1);\n");
  writeFileSync(file, once(once(once(rollback, '"forkex/virtax"', JSON.stringify(new URL("../src/virtax.ts", import.meta.url).href)), '{ run: "nightly-review" }', '{ run: "nightly-review", service: "SERVICE" }'),
    waits, `try { ${waits} } catch (error) { console.log("REPORT " + JSON.stringify((await run.report()).problems)); throw error; }`));
  const out = await new Promise<string>((resolve) => void execFile(process.execPath, ["--no-warnings", join(root, "test/example-run.ts"), folder, file], { timeout: 60_000 }, (_error, text) => resolve(text)));
  const [, problems] = /^REPORT (.*)$/m.exec(out) ?? assert.fail(`rollback.mjs did not ask for the report: ${out}`);
  assert.deepEqual((JSON.parse(problems!) as { detail: string }[]).map(({ detail }) => detail.replace(/mch_\w+/, "M")), ["M was expected and never heard of"]);
  assert.ok(readme.includes("`was expected and never heard of`"));
});
