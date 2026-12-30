// A recording has to name the Virtax release it was made on: the one that is given, and 0.1.26 when none is.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, ".."), scratch = mkdtempSync(join(tmpdir(), "forkallie-version-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

// Virtax's fake control plane answers in its own process only, so this is loaded ahead of the script. Each machine says it
// read the clock three times, the last time after the capture, and drew a value of its own after that.
const cluster = `
import { existsSync } from "node:fs";
import { join } from "node:path";
import { control } from "virtax/testing";
let machines = 0;
const known = new Map(), released = new Set();
const cluster = await control({ exec: ({ machine, command }) => {
  if (!known.has(machine)) known.set(machine, ++machines);
  if (/method:\\s*"POST"/.test(command.join(" "))) released.add(machine);
  const own = "own-" + known.get(machine);
  return { output: JSON.stringify({ phase: released.has(machine) ? "done" : "barrier", marker: "m", counter: 1, after: [{ kernel: own }, {}], times: "1,2," + own, draws: "a,b," + own }) };
} });
process.env.VIRTAX_API = "127.0.0.1:" + cluster.server.port;
process.env.VIRTAX_API_KEY = "a-test-key";
// It would keep the script from ending. The last thing that is written is random.json.
const over = setInterval(() => { if (existsSync(join(process.argv[2], "random.json"))) clearInterval(over), void cluster.close(); }, 50);
`;
mkdirSync(join(scratch, "bin"));
mkdirSync(join(scratch, "dist"));
symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"));
writeFileSync(join(scratch, "cluster.mjs"), cluster);
writeFileSync(join(scratch, "bin/npm"), "#!/bin/sh\n", { mode: 0o755 });
for (const bundle of ["recorder", "entropy", "reseed"]) writeFileSync(join(scratch, `dist/${bundle}.mjs`), "// nothing\n");

for (const [given, named] of [[undefined, "0.1.26"], ["0.1.27", "0.1.27"]] as const) test(`the random draws name the release they ran on, as each run does: ${given ?? "none given"}`, () => {
  const { VIRTAX_VERSION: _, ...env } = process.env, out = join(scratch, named);
  const { status, stderr } = spawnSync(process.execPath, ["--import", "./cluster.mjs", join(root, "scripts/random.ts"), out], {
    cwd: scratch, encoding: "utf8", timeout: 60_000, env: { ...env, PATH: `${join(scratch, "bin")}:${env["PATH"]}`, ...(given ? { VIRTAX_VERSION: given } : {}) },
  });
  assert.ok(readdirSync(scratch).includes(named), stderr);
  const release = (file: string): unknown => (JSON.parse(readFileSync(file, "utf8")) as { virtax: unknown }).virtax;
  assert.deepEqual(readdirSync(join(out, "raw")).map((run) => release(join(out, "raw", run, "manifest.json"))), [named, named]);
  assert.equal(release(join(out, "random.json")), named);
  assert.equal(status, 0, stderr);
});

const workflow = readFileSync(join(root, ".github/workflows/prove.yml"), "utf8");
/** The script of a named step that has a block of lines. */
const step = (name: string): string => {
  const [, script] = new RegExp(`- name: ${name}\\n        run: \\|.*\\n((?:          .*\\n)+)`).exec(workflow) ?? [];
  assert.ok(script, name);
  return script.replaceAll(/^ {10}/gm, "");
};
test("the proof workflow takes the release as an input, and plays 0.1.26 when none is chosen", () => {
  assert.match(workflow, /\n      virtax:\n        description: .+\n        default: "0\.1\.26"\n/);
  assert.match(workflow, /\n    env:\n      VIRTAX_VERSION: \$\{\{ inputs\.virtax \}\}\n/);
  // Text that somebody typed must reach a shell as a variable only.
  const inputs = workflow.split("\n").filter((line) => line.includes("${{ inputs."));
  assert.deepEqual(inputs.map((line) => line.trim()), ["group: prove-${{ github.ref }}-${{ inputs.virtax }}", "VIRTAX_VERSION: ${{ inputs.virtax }}", "CHILDREN: ${{ inputs.children }}"]);
});
test("the proof workflow refuses a release that is not digits and dots, before anything else", () => {
  const script = step("Which Virtax");
  assert.equal(workflow.slice(workflow.indexOf("\n    steps:\n") + "\n    steps:\n".length).trimStart().startsWith("- name: Which Virtax\n"), true);
  const refuses = (given: string): boolean => spawnSync("bash", ["-e", "-o", "pipefail", "-c", script], { env: { PATH: process.env["PATH"], VIRTAX_VERSION: given } }).status !== 0;
  for (const given of ["0.1.26", "0.1.27", "10.20.30"]) assert.equal(refuses(given), false, given);
  for (const given of ["", "latest", "0.1.27; id", "$(id)", "0.1.27\n0.1.26", "0.1.27\nx", "v0.1.27", "0.1.27-rc.1", "../0.1.27", "...", "0.1", " 0.1.27"]) assert.equal(refuses(given), true, JSON.stringify(given));
});
test("the proof workflow installs the SDK of another release after the checks, and nothing for 0.1.26", () => {
  const at = ["- run: npm ci\n", "- run: npm run check && npm test\n", "- name: The SDK of the other release\n        if: env.VIRTAX_VERSION != '0.1.26'\n        run: npm install --no-save \"virtax@$VIRTAX_VERSION\"\n", "scripts/one-host"].map((part) => workflow.indexOf(part));
  assert.ok(at.every((where, index) => where > (at[index - 1] ?? 0)), String(at));
});
