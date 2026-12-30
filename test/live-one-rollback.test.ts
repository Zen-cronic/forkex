// `--rollback CASE` plays one of the four cases of `--rollbacks`. The runner really runs, against Virtax's fake control
// plane, which answers in this process only, and a real ledger. The machines are made up: they are done as soon as they are released.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { control } from "virtax/testing";
import { Ledger } from "../src/core/ledger.ts";
import { serve } from "../src/service/server.ts";

const main = join(import.meta.dirname, "../src/live/main.ts");
const scratch = mkdtempSync(join(tmpdir(), "forkallie-one-rollback-"));
const built = join(scratch, "built");
const cases = ["once", "twice", "killed", "sleep"] as const;
let service: Server | undefined, closeCluster = async (): Promise<void> => {};
after(async () => {
  await closeCluster();
  service?.closeAllConnections();
  service?.close();
  rmSync(scratch, { recursive: true, force: true });
});

before(async () => {
  service = serve(new Ledger(":memory:"), { whoIs: async () => undefined, isHost: () => true });
  await new Promise<void>((resolve) => service!.listen(0, "127.0.0.1", resolve));
  const released = new Set<string>();
  let counter = 0;
  const cluster = await control({ exec: ({ machine, command }) => {
    const { name } = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()].find(({ id }) => id === machine)!;
    // The provider is only asked how many receipts it has.
    if (name.endsWith("-provider")) return { output: "2\n" };
    if (name.endsWith("-source")) {
      const provider = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()].find((one) => one.name === name.replace(/-source$/, "-provider"))!.id;
      cluster.files(provider).set("/data/receipts.jsonl", { type: "ENTRY_TYPE_FILE", bytes: Buffer.from("") });
    }
    if (/method:\s*"POST"/.test(command.join(" "))) released.add(machine);
    const stuck = name.includes("-rollback-killed-") && name.endsWith("-source");
    return { output: JSON.stringify({ phase: !released.has(machine) ? "barrier" : stuck ? "running" : "done", pid: 1, wall: Date.now(), marker: "marker", startedAt: 1, counter: ++counter, answers: ["msg_1"] }) };
  } });
  closeCluster = () => cluster.close();

  // The machines run no bundle, so nothing is built: the runner finds an `npm` that only leaves a file.
  mkdirSync(join(scratch, "bin"));
  mkdirSync(join(scratch, "dist"));
  writeFileSync(join(scratch, "bin/npm"), `#!/bin/sh\n: > '${built}'\n`, { mode: 0o755 });
  for (const bundle of ["guest", "library", "recorder"]) writeFileSync(join(scratch, `dist/${bundle}.mjs`), "// nothing\n");
  Object.assign(process.env, {
    PATH: `${join(scratch, "bin")}:${process.env["PATH"]}`, VIRTAX_API: `127.0.0.1:${cluster.server.port}`, VIRTAX_API_KEY: "a-test-key",
    FORKALLIE_URL: `http://127.0.0.1:${(service.address() as AddressInfo).port}`,
  });
});

interface Manifest { run: string; agent: string; checkpoint: string; rollback?: string; outcome: string; failure?: string; machines?: unknown[] }
/** `beforeBuild` is what stderr had when the build began: the lines that were there without its file. */
async function play(what: string, ...more: string[]) {
  const out = join(scratch, ["runs", what, ...more].join("-")), { argv } = process, { log, error } = console, cwd = process.cwd();
  let stdout = "", stderr = "", beforeBuild = "";
  rmSync(built, { force: true });
  process.argv = [argv[0]!, "main.ts", "--rollback", what, ...more, "--out", out];
  process.chdir(scratch);
  console.log = (line: string) => void (stdout += `${line}\n`);
  console.error = (line: string) => {
    stderr += `${line}\n`;
    if (!existsSync(built)) beforeBuild = stderr;
  };
  try {
    // Another name each time, or it would run once only.
    await import(`../src/live/main.ts?${[what, ...more].join("&")}`);
    return { status: process.exitCode, stdout, stderr, beforeBuild, runs: readdirSync(out).map((name) => JSON.parse(readFileSync(join(out, name, "manifest.json"), "utf8")) as Manifest) };
  } finally {
    Object.assign(console, { log, error });
    process.argv = argv;
    process.chdir(cwd);
    process.exitCode = 0;
  }
}

for (const [what, machines] of [["once", 2], ["twice", 3], ["sleep", 1]] as const) test(`--rollback ${what} plays that case alone, with the forkallie agent`, async () => {
  const { status, stdout, stderr, beforeBuild, runs } = await play(what);
  assert.equal(status, 0, stderr);
  assert.deepEqual(runs.map((run) => [run.agent, run.checkpoint, run.rollback, run.outcome, run.machines?.length]), [["forkallie", "between", what, "completed", machines]]);
  assert.equal(stdout.split("\n").filter((line) => line.startsWith("| forkallie | between, ")).length, 1, stdout);
  // The wait for the build is explained before it begins, and not among the results.
  assert.ok(existsSync(built), "control: the build was called");
  assert.match(beforeBuild, /^building [^\n]+\n$/);
  assert.doesNotMatch(stdout, /building/);
});

test("--rollback killed plays that case alone, and stops the first machine by force", async () => {
  const { status, stderr, runs } = await play("killed");
  // These machines make no calls, so the runner finds, once it has stopped the first one, that the ledger knows of none.
  assert.equal(status, 1);
  assert.match(stderr, /FAILED forkallie between rollback killed: .*never claimed, when the machine was stopped/);
  assert.deepEqual(runs.map((run) => [run.agent, run.rollback, run.outcome]), [["forkallie", "killed", "failed"]]);
});

test("--rollback plays the agent that is named, when that one has Forkallie", async () => {
  for (const agent of ["forkallie", "openai-forkallie"]) {
    const { status, stderr, runs } = await play("once", "--agent", agent);
    assert.equal(status, 0, stderr);
    assert.deepEqual(runs.map((run) => [run.agent, run.rollback, run.outcome]), [[agent, "once", "completed"]]);
  }
});

/** What the runner says when it refuses. It finds no npm and no server, so past its checks it could only fail in another way. */
const refused = (...args: string[]): string => {
  const { status, stderr } = spawnSync(process.execPath, [main, ...args], { cwd: scratch, encoding: "utf8", env: { PATH: "" }, timeout: 30_000 });
  assert.notEqual(status, 0);
  return /Error: (.*)/.exec(stderr)?.[1] ?? "";
};
test("--rollback refuses a case it does not know, and lists those it does", () => {
  for (const what of ["thrice", "", "Once", "constructor"]) assert.equal(refused("--rollback", what), `--rollback takes one of: ${cases.join(", ")}`);
});
test("--rollback goes with no other set of runs and no nested fork, and says so", () => {
  for (const other of ["--matrix", "--kills", "--rollbacks", "--library", "--nested"]) for (const args of [["--rollback", "once", other], [other, "--rollback", "once"]]) {
    assert.equal(refused(...args), "--rollback plays one case, and can't be combined with --matrix, --kills, --rollbacks, --library or --nested");
  }
});
test("--rollback refuses an agent without Forkallie, and does not play another one instead", () => {
  for (const agent of ["stock", "openai"]) assert.equal(refused("--agent", agent, "--rollback", "once"), "--agent beside --rollback takes one of: forkallie, openai-forkallie");
});
