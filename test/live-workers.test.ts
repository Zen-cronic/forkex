// LW1 to LW9: `--workers` plays an agent that spreads out, one that moves in a call, and one whose worker loses its power.
// The runner really runs, against Virtax's fake control plane, real journals of three workers and a real collector.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { playWorkers, workersOptions } from "../src/live/all-workers.ts";
import { bearsOut, type Recording, type Stage } from "../src/live/replay.ts";
import type { Report } from "../src/core/ledger.ts";
import { digests, seal } from "../src/live/seal.ts";
import { verify, wrong } from "../src/verify.ts";
import { names, SeveralWorld, token } from "./several-world.ts";

const root = new URL("..", import.meta.url).pathname;
let world: SeveralWorld;
interface Played { exit: number; out: string; said: string; runs: Record<string, string>; left: Record<string, string[]>; power: string[] }
/** Plays `--workers` with these options, and keeps all that it printed. */
async function play(name: string, options: { cut?: boolean; database?: string; onLine?: (line: string) => void } = {}): Promise<Played> {
  const { log, error } = console, out = join(world.scratch, name), { entries, cut, restore } = world.programs;
  const printed = { out: "", said: "" };
  world.power.length = 0;
  console.log = (line: string) => void (printed.out += `${line}\n`);
  console.error = (line: string) => { printed.said += `${line}\n`; options.onLine?.(line); };
  let exit: number;
  try {
    exit = await playWorkers(workersOptions({ out, ...(options.database === undefined ? { entries } : { database: options.database }), ...(options.cut === false ? {} : { cut, restore }) }));
  } finally {
    Object.assign(console, { log, error });
  }
  const runs: Record<string, string> = {};
  try {
    for (const run of readdirSync(out)) runs[/^forkex-between-workers-(\w+)-/.exec(run)![1]!] = join(out, run);
  } catch {}
  return { exit, ...printed, runs, left: world.left(), power: [...world.power] };
}
const json = <Thing>(directory: string, file: string): Thing => JSON.parse(readFileSync(join(directory, file), "utf8")) as Thing;
const receiptsOf = (directory: string): { id: string }[] => readFileSync(join(directory, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string });
interface Manifest { outcome: string; failure?: string; cleanupFailures?: string[]; workers: { what: string; names: string[]; cut?: string }; machines: { id: string; called: string; on: string[]; from: string | null; replaces: string | null }[]; cut?: { namedMs: number; restoredMs: number; backMs: number }; commit: string; virtax: string; node: string; files: Record<string, string> }
const nothing = { machines: [], points: [], disks: [], networks: [] };

let all: Played;
before(async () => {
  world = await SeveralWorld.start();
  all = await play("all");
}, { timeout: 240_000 });
after(() => world.close());

test("all three runs are played, one after the other, and each is right", () => {
  assert.equal(all.exit, 0, `${all.said}\n${all.out}`);
  assert.deepEqual(Object.keys(all.runs).sort(), ["cut", "move", "spread"]);
  for (const directory of Object.values(all.runs)) assert.equal(wrong(verify(directory)), undefined);
  const order = [...all.said.matchAll(/s {2}(spread|move|cut): /g)].map(([, what]) => what);
  assert.deepEqual(order, ["spread", "move", "cut"]);
});

test("spread: the source, its copies and the replacement are on three workers, and the receipts bear the count out", () => {
  const { machines } = json<Manifest>(all.runs["spread"]!, "manifest.json"), report = json<Report>(all.runs["spread"]!, "ledger.json");
  assert.deepEqual(machines.map(({ on }) => on), [["worker-0"], ["worker-1"], ["worker-2"], ["worker-2"]]);
  assert.equal(machines[3]!.replaces, machines[1]!.id);
  assert.deepEqual([report.verdict, report.count, receiptsOf(all.runs["spread"]!).length], ["VERIFIED", 5, 5]);
  for (const { id } of machines) assert.ok(report.operations.some(({ machine }) => machine === id), `${id} made a call`);
});

test("move: the machine moves while its call is under way, and calls and closes on the other worker", () => {
  const directory = all.runs["move"]!, { machines, moved } = json<Manifest & { moved: { calling: string[] } }>(directory, "manifest.json");
  assert.deepEqual([machines.map(({ on }) => on), moved.calling], [[["worker-1", "worker-2"]], ["call-2"]]);
  const { verdict, count, workers } = json<Report>(directory, "ledger.json");
  assert.deepEqual([verdict, count, workers!.map(({ worker }) => worker).sort()], ["VERIFIED", 3, ["worker-1", "worker-2"]]);
});

test("cut: the report names the dark worker in time, and counts what the receipts say once it is back", () => {
  const directory = all.runs["cut"]!, { cut, workers } = json<Manifest>(directory, "manifest.json");
  assert.deepEqual(workers, { what: "cut", names: ["worker-0", "worker-1", "worker-2"], cut: "worker-1" });
  assert.ok(cut!.namedMs <= 10_000 && cut!.backMs >= cut!.restoredMs, JSON.stringify(cut));
  const before = json<Stage>(directory, "before.json"), dark = json<Stage>(directory, "dark.json"), final = json<Report>(directory, "ledger.json");
  assert.equal(before.report.count, 5);
  assert.equal(dark.report.verdict, "UNVERIFIED");
  assert.ok(dark.report.problems.some(({ kind, detail }) => (kind === "absent" || kind === "unheard") && detail.startsWith("worker-1, ")));
  assert.deepEqual([final.verdict, final.count, receiptsOf(directory).length], ["UNVERIFIED", 8, 8]);
  assert.match(all.out, /is UNVERIFIED because\n {2}\S/);
});

test("only the worker that the program chose is cut, and it is given its power back once", () => {
  assert.deepEqual(all.power, [`cut ${names[1]}`, `restore ${names[1]}`]);
  const providers = (world.cluster.server.calls as { method: string; request?: Record<string, any> }[]).filter(({ method, request }) => method === "Machine.Create" && String(request?.["described"]?.["name"] ?? request?.["name"]).endsWith("-provider"));
  assert.ok(providers.length > 0 && providers.every(({ request }) => request!["on"] === names[0]), "the test provider is never on it");
});

test("the recorded entries give each recorded report again", () => {
  for (const [what, directory] of Object.entries(all.runs)) {
    const run = json<{ run: string }>(directory, "manifest.json").run, recording = json<Recording>(directory, "entries.json");
    assert.ok(bearsOut(run, recording, { journals: recording.journals, report: json<Report>(directory, "ledger.json") }), what);
    for (const file of what === "cut" ? ["before.json", "dark.json"] : []) assert.ok(bearsOut(run, recording, json<Stage>(directory, file)), file);
  }
});

test("the evidence has all it needs, and no name of a worker, address, token or key", () => {
  for (const directory of Object.values(all.runs)) {
    const manifest = json<Manifest>(directory, "manifest.json");
    assert.deepEqual([manifest.outcome, manifest.cleanupFailures, manifest.node], ["completed", undefined, process.version]);
    assert.ok(manifest.commit && manifest.virtax);
    assert.deepEqual(manifest.files, digests(directory));
    assert.ok(["entries.json", "ledger.json", "receipts.jsonl"].every((file) => /^[0-9a-f]{64}$/.test(manifest.files[file]!)));
    for (const file of readdirSync(directory)) {
      const text = readFileSync(join(directory, file), "utf8");
      for (const word of [...names, token, "a-test-key", "127.0.0.1", "10.0.0."]) assert.ok(!text.includes(word), `${file} of ${directory} has ${word}`);
      assert.doesNotMatch(text, /\b\d{1,3}(\.\d{1,3}){3}\b/, file);
    }
  }
});

test("the lines are short, begin with the seconds, use the agreed words, and tell of the cut", () => {
  const lines = all.said.split("\n").filter(Boolean);
  for (const line of [...lines, ...all.out.split("\n").filter((line) => !line.startsWith("  "))]) assert.ok(line.length <= 100, `${line.length}: ${line}`);
  for (const line of lines) {
    assert.match(line, /^ {0,5}\d+\.\ds {2}\S/);
    assert.doesNotMatch(line, /captur|operation|in flight/i);
    assert.match(line, /^[ -~]*$/, "plain ASCII, which every terminal shows");
    for (const word of [...names, token]) assert.ok(!line.includes(word), line);
  }
  for (const said of [/worker-1 lost its power/, /worker-1 is back/, /copy-1 on worker-1: call-\d+ answered/, /Forkex says UNVERIFIED, 8 calls: it waits for worker-1 alone, \d+\.\d s after the cut/]) assert.match(all.said, said);
});

test("everything that the runs made is removed", () => assert.deepEqual(all.left, nothing));

test("the checker's table names the runs, and the negative control notices every break in them", () => {
  const base = join(world.scratch, "all"), node = (...args: string[]) => spawnSync(process.execPath, ["--no-warnings", ...args], { encoding: "utf8", cwd: root });
  const checked = node("src/verify.ts", base);
  assert.equal(checked.status, 0, checked.stderr);
  for (const said of [/copies on other workers/, /moved during a call/, /a worker lost its power/, /3 run\(s\) checked, 0 wrong/]) assert.match(checked.stdout, said);
  const { status, stdout } = node("scripts/tamper.ts", base);
  assert.equal(status, 0, stdout);
  for (const what of ["one entry of a worker's journal removed", "the last entry of a worker's journal removed", "one entry changed: another answer", "one entry changed: another machine", "the dark worker not named", "the case of the workers removed from the manifest"]) assert.ok(stdout.includes(`- noticed: ${what}`), `${what}\n${stdout}`);
});

test("a count that is not the receipts' makes a run wrong", () => {
  for (const [what, directory] of Object.entries(all.runs)) {
    const copy = join(world.scratch, `fewer-${what}`);
    cpSync(directory, copy, { recursive: true });
    const lines = readFileSync(join(copy, "receipts.jsonl"), "utf8").split("\n").filter(Boolean);
    writeFileSync(join(copy, "receipts.jsonl"), `${[...lines, lines[0]!.replace(/msg_\w{8}/, "msg_00000000")].join("\n")}\n`);
    seal(copy);
    assert.ok(wrong(verify(copy)), what);
  }
});

test("without --cut and --restore two runs are played, and it says so; the collector's file is read here with --database", { timeout: 120_000 }, async () => {
  const { exit, said, runs, power, left } = await play("two", { cut: false, database: world.database });
  assert.deepEqual([exit, Object.keys(runs).sort(), power, left], [0, ["move", "spread"], [], nothing], said);
  assert.match(said, /without --cut and --restore, no worker loses its power/);
});

test("with fewer than three workers that are alive and serving, it makes nothing", async () => {
  const { state, server } = world.cluster, members = state["members"] as Record<string, unknown>[], from = server.calls.length;
  for (const over of [{ health: "HEALTH_DEAD" }, { membership: "MEMBERSHIP_DRAINING" }, { placement: "PLACEMENT_EXCLUDED" }]) {
    state["members"] = [members[0], members[1], { ...members[2], ...over }];
    const { exit, said, runs } = await play("few");
    assert.deepEqual([exit, runs], [1, {}]);
    assert.match(said, /needs three workers that are alive and serving, and this cluster has 2\. Nothing was made\./);
  }
  state["members"] = members;
  assert.deepEqual([...new Set(server.calls.slice(from).map(({ method }) => method))], ["Cluster.Nodes"]);
});

test("Ctrl-C while the worker is dark gives it its power back and removes everything", { timeout: 120_000 }, async () => {
  const { error } = console;
  let struck = false;
  world.onCall = () => {
    if (!world.power.some((one) => one.startsWith("cut")) || struck) return;
    struck = true;
    process.emit("SIGINT");
  };
  const { exit, runs, power, left, said } = await play("stopped");
  world.onCall = () => {};
  console.error = error;
  assert.ok(struck);
  assert.deepEqual([exit, power, left], [1, [`cut ${names[1]}`, `restore ${names[1]}`], nothing], said);
  const { outcome, failure } = json<Manifest>(runs["cut"]!, "manifest.json");
  assert.deepEqual([outcome, failure], ["failed", "it was stopped by whoever started it"]);
});

test("once the worker has its power back, a run that ends early doesn't give it back again (Y4)", { timeout: 120_000 }, async () => {
  const { exit, power, left, said } = await play("stopped-later", { onLine: (line) => { if (line.endsWith("worker-1 has its power back, and starts")) process.emit("SIGINT"); } });
  assert.match(said, /stopping: what the run made is removed first/);
  assert.deepEqual([exit, power, left], [1, [`cut ${names[1]}`, `restore ${names[1]}`], nothing], said);
});

test("a run whose program fails is kept, and what it made is removed", { timeout: 120_000 }, async () => {
  // Its output is cut to a length, and that would leave a part of the token (Y7).
  writeFileSync(world.programs.cut, `#!/bin/sh\necho somebody@host-of-somebody "$FORKEX_COLLECT_TOKEN${" ".repeat(330)}no" $1 at $FORKEX_SERVICE with $FORKEX_COLLECT_TOKEN and $VIRTAX_API_KEY >&2\nexit 3\n`, { mode: 0o755 });
  const { exit, runs, power, left, said } = await play("refused");
  assert.deepEqual([exit, power, left], [1, [`restore ${names[1]}`], nothing], said);
  // What it said is for the screen only.
  assert.equal(json<Manifest>(runs["cut"]!, "manifest.json").failure, "cut ended with 3");
  assert.match(said, /^FAILED cut: cut ended with 3$/m);
  assert.match(said, /cut said: .*no worker-1 at the collector with \[token\] and \[key\]$/m);
  const secrets = [token, "a-test-key"].flatMap((secret) => (secret.length < 12 ? [secret] : Array.from({ length: secret.length - 11 }, (_, at) => secret.slice(at, at + 12))));
  for (const text of [said, ...readdirSync(runs["cut"]!).map((file) => readFileSync(join(runs["cut"]!, file), "utf8"))]) for (const part of [...secrets, ...names]) assert.ok(!text.includes(part), "a part of a secret, or a worker's name");
  assert.ok(!readFileSync(join(runs["cut"]!, "manifest.json"), "utf8").includes("somebody"));
});

test("a program for the entries that prints something else is named, and nothing of what it printed is kept", { timeout: 120_000 }, async () => {
  const { entries } = world.programs, kept = readFileSync(entries, "utf8");
  writeFileSync(entries, "#!/bin/sh\necho $FORKEX_COLLECT_TOKEN\n", { mode: 0o755 });
  const { exit, runs, said, left } = await play("no-json", { cut: false });
  writeFileSync(entries, kept, { mode: 0o755 });
  assert.deepEqual([exit, left], [1, nothing]);
  for (const what of ["spread", "move"]) assert.equal(json<Manifest>(runs[what]!, "manifest.json").failure, "print entries did not print the JSON of src/live/entries.ts");
  assert.ok(!said.includes(token.slice(0, 9)), said);
});

test("the command turns down what does not go together, before it asks a cluster", () => {
  const said = (args: string[], env: Record<string, string> = { FORKEX_SERVICE: "http://10.0.0.9:7411", FORKEX_COLLECT_TOKEN: token }) => {
    const { status, stderr } = spawnSync(process.execPath, ["--no-warnings", join(root, "src/live/main.ts"), ...args], { encoding: "utf8", env: { PATH: "", ...env } });
    assert.notEqual(status, 0);
    return stderr;
  };
  const entries = ["--entries", process.execPath];
  assert.match(said(["--workers"]), /--workers needs the collector's file: --database FILE when it is on this computer/);
  assert.match(said(["--workers", ...entries, "--database", "x"]), /takes --database or --entries, not both/);
  assert.match(said(["--workers", "--database", "./nowhere"]), /there is no file at \.\/nowhere/);
  assert.match(said(["--database", "x"]), /belong to --workers/);
  assert.match(said(["--workers", ...entries], {}), /FORKEX_SERVICE/);
  assert.match(said(["--workers", ...entries, "--cut", process.execPath]), /--cut and --restore go together/);
  assert.match(said(["--workers", ...entries, "--cut", "./nowhere", "--restore", process.execPath]), /--cut takes the path of a program, and there is none at \.\/nowhere/);
  assert.match(said(["--workers", "--matrix"]), /--workers plays runs of its own/);
  assert.match(said(["--cut", process.execPath]), /belong to --workers/);
});
