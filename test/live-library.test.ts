// P2: `--library` plays three cases with the agent that is built on the OpenAI SDK, and the other runs are what they were.
// The runner really runs, against Virtax's fake control plane and a real ledger. The machines are made up: they stop at the
// barrier at once, and are done as soon as they are released.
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

const scratch = mkdtempSync(join(tmpdir(), "forkallie-live-library-"));
let service: Server | undefined, closeCluster = async (): Promise<void> => {};
after(async () => {
  await closeCluster();
  service?.closeAllConnections();
  service?.close();
  rmSync(scratch, { recursive: true, force: true });
});

interface Config { run: string; agent: string; checkpoint: string; flush: boolean; provider: string; delay?: number }
interface Manifest { run: string; agent: string; checkpoint: string; rollback?: string; flush: boolean; outcome: string; cleanupFailures?: unknown; machines: { id: string; from: string | null; replaces: string | null }[] }
interface Played { directory: string; manifest: Manifest; files: string[] }
/** What each source machine was given: its program and its configuration, by run. */
const given = new Map<string, { program: string; config: Config }>();
/** The runs of one call of the runner, in the order they began, and what it printed. */
interface Called { runs: Played[]; printed: string; exit: unknown }
const called: Record<"library" | "matrix" | "alone", Called> = {} as never;

before(async () => {
  const ledger = new Ledger(":memory:");
  service = serve(ledger, { whoIs: async () => undefined, isHost: () => true });
  await new Promise<void>((resolve) => service!.listen(0, "127.0.0.1", resolve));
  process.env["FORKALLIE_URL"] = `http://127.0.0.1:${(service.address() as AddressInfo).port}`;
  const released = new Set<string>();
  let counter = 0;
  const cluster = await control({ exec: ({ machine, command }) => {
    const { name } = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()].find(({ id }) => id === machine)!;
    if (name.endsWith("-source")) {
      const its = cluster.files(machine), read = (path: string): string => Buffer.from(its.get(path)!.bytes!).toString();
      const config = JSON.parse(read("/app/config.json")) as Config;
      given.set(config.run, { program: read("/app/main.mjs"), config });
      const provider = [...(cluster.state["machines"] as Map<string, { id: string; name: string }>).values()].find((one) => one.name === `${config.run}-provider`)!.id;
      cluster.files(provider).set("/data/receipts.jsonl", { type: "ENTRY_TYPE_FILE", bytes: Buffer.from("") });
    }
    if (/method:\s*"POST"/.test(command.join(" "))) released.add(machine);
    return { output: JSON.stringify({ phase: released.has(machine) ? "done" : "barrier", pid: 1, wall: Date.now(), marker: "marker", startedAt: 1, counter: ++counter, answers: [] }) };
  } });
  closeCluster = () => cluster.close();
  process.env["VIRTAX_API"] = `127.0.0.1:${cluster.server.port}`;
  process.env["VIRTAX_API_KEY"] = "a-test-key";

  // The machines run no bundle, so nothing is built: the runner finds an `npm` that does nothing.
  mkdirSync(join(scratch, "bin"));
  mkdirSync(join(scratch, "dist"));
  writeFileSync(join(scratch, "bin/npm"), "#!/bin/sh\n", { mode: 0o755 });
  for (const bundle of ["guest", "library", "recorder"]) writeFileSync(join(scratch, `dist/${bundle}.mjs`), `// ${bundle}\n`);
  const { PATH } = process.env, { argv } = process, { log, error } = console, cwd = process.cwd();
  process.env["PATH"] = `${join(scratch, "bin")}:${PATH}`;
  process.chdir(scratch);
  console.error = () => {};
  try {
    for (const [name, args] of [["library", ["--library"]], ["matrix", ["--matrix"]], ["alone", ["--agent", "openai", "--children", "1"]]] as const) {
      let printed = "";
      console.log = (line: string) => void (printed += `${line}\n`);
      const out = join(scratch, name);
      process.exitCode = 0;
      process.argv = [argv[0]!, "main.ts", ...args, "--together", "1", "--out", out];
      // Each address is a module of its own, so that the runner runs again.
      await import(`../src/live/main.ts?${name}`);
      const runs = readdirSync(out).map((run) => join(out, run)).map((directory) => ({ directory, files: readdirSync(directory), manifest: JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as Manifest & { startedAt: string } }));
      called[name] = { runs: runs.sort((a, b) => a.manifest.startedAt.localeCompare(b.manifest.startedAt)), printed, exit: process.exitCode };
    }
  } finally {
    Object.assign(console, { log, error });
    process.env["PATH"] = PATH;
    process.argv = argv;
    process.chdir(cwd);
    process.exitCode = 0;
  }
});

const summary = ({ manifest: { agent, checkpoint, rollback, machines } }: Played): unknown[] => [agent, checkpoint, rollback, machines.length];

test("--library plays the library's agent forked without and with Forkallie, and rolled back once with it", () => {
  const { runs, exit, printed } = called.library;
  assert.equal(exit, 0);
  assert.deepEqual(runs.map(summary), [["openai", "between", undefined, 3], ["openai-forkallie", "between", undefined, 3], ["openai-forkallie", "between", "once", 2]]);
  for (const { manifest } of runs) {
    assert.deepEqual([manifest.outcome, manifest.cleanupFailures, manifest.flush], ["completed", undefined, false]);
    assert.ok(printed.includes(`| ${manifest.agent} | between`));
  }
});

test("--library gives each source the library's program, and the address of the provider's chat path", () => {
  for (const { manifest } of called.library.runs) {
    const { program, config } = given.get(manifest.run)!;
    assert.equal(program, "// library\n");
    assert.match(config.provider, /^http:\/\/[\d.]+:9101\/v1$/);
    assert.deepEqual([config.agent, config.checkpoint, config.delay], [manifest.agent, "between", undefined]);
  }
});

test("--library declares the machines of the agent with Forkallie only, and keeps the evidence of each kind", () => {
  const [stock, forked, back] = called.library.runs, common = ["deliveries.json", "manifest.json", "receipts.jsonl", "traces.json"];
  assert.deepEqual([stock, forked, back].map((run) => run!.files.sort()), [common, [...common, "ledger.json"].sort(), [...common, "ledger.json", "undone.json"].sort()]);
  for (const { directory, manifest } of [forked!, back!]) {
    const { machines } = JSON.parse(readFileSync(join(directory, "ledger.json"), "utf8")) as { machines: { machine: string }[] };
    assert.deepEqual(machines.map(({ machine }) => machine).sort(), manifest.machines.map(({ id }) => id).sort());
  }
  const [first, second] = back!.manifest.machines;
  assert.deepEqual([second!.from, second!.replaces], [first!.id, first!.id]);
});

test("the matrix is what it was: the two hand-written agents, with their own program and the provider's own path", () => {
  const { runs, exit } = called.matrix;
  assert.equal(exit, 0);
  const each = (agent: string) => runs.filter(({ manifest }) => manifest.agent === agent).length;
  assert.deepEqual([runs.length, each("stock"), each("forkallie")], [18, 9, 9]);
  for (const { manifest } of runs) {
    const { program, config } = given.get(manifest.run)!;
    assert.equal(program, "// guest\n");
    assert.match(config.provider, /^http:\/\/[\d.]+:9101\/$/);
  }
});

test("one run of the library's agent can be asked for by name", () => {
  assert.deepEqual([called.alone.exit, called.alone.runs.map(summary)], [0, [["openai", "between", undefined, 2]]]);
  assert.ok(!existsSync(join(called.alone.runs[0]!.directory, "ledger.json")));
});

test("the runner takes both library agents by name, and turns down --library without a fork", () => {
  const main = new URL("../src/live/main.ts", import.meta.url).pathname;
  const said = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { encoding: "utf8", env: { PATH: "" } }).stderr;
  assert.match(said("--agent", "nobody"), /--agent takes one of: stock, forkallie, openai, openai-forkallie/);
  assert.match(said("--library", "--children", "0"), /Error: --children takes a whole number/);
});

test("--library goes with no other set of runs, nested fork or other program, and says so before it builds", () => {
  const main = new URL("../src/live/main.ts", import.meta.url).pathname;
  for (const other of [["--matrix"], ["--kills"], ["--rollbacks"], ["--nested"], ["--program", "dist/entropy.mjs"]]) for (const args of [["--library", ...other], [...other, "--library"]]) {
    const { status, stderr } = spawnSync(process.execPath, [main, ...args], { encoding: "utf8", env: { PATH: "" }, timeout: 30_000 });
    assert.notEqual(status, 0);
    assert.equal(/Error: (.*)/.exec(stderr)?.[1], "--library plays three runs of its own, and can't be combined with --matrix, --kills, --rollbacks, --rollback, --nested or --program");
    assert.doesNotMatch(stderr, /building/);
  }
});

test("the workflow gives each run that forks the number of forks it was started with", () => {
  const plays = readFileSync(new URL("../.github/workflows/prove.yml", import.meta.url), "utf8").split("\n").filter((line) => line.includes("src/live/main.ts") && !line.includes("--rollbacks"));
  assert.deepEqual(plays.map((line) => /--(matrix|library|kills)/.exec(line)?.[1]), ["matrix", "library", "kills"]);
  for (const line of plays) assert.ok(line.includes('--children "$CHILDREN"'), line);
});

test("an agent without Forkallie cannot be rolled back, whichever it is", async () => {
  const { runExperiment } = await import("../src/live/experiment.ts");
  const plain = { checkpoint: "between", children: 0, flush: false, directory: scratch, rollback: "once" } as const;
  for (const agent of ["stock", "openai"] as const) await assert.rejects(runExperiment({ ...plain, agent }), /a rollback takes the forkallie agent, or openai-forkallie/);
});
