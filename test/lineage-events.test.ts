// LI3 and LI4 as a real cluster plays them: what `forkex watch` prints when Virtax's event log is cut in the middle of a
// position, when it no longer reaches back and does not say so, and when a machine is not as new as it looks. The command
// runs against Virtax's own fake control plane, whose event log and machines are given here.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url)), onlyFake = new URL("only-fake.ts", import.meta.url).href;
const scratch = mkdtempSync(join(tmpdir(), "forkex-events-")), children: ChildProcess[] = [];
after(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
});

// As control/bin/src/cluster.rs answers: with no `after` the stream begins at what happens now, else it gives what is past
// that position and still in the log, with no word about what is not. With `machine` it gives that machine's events only.
writeFileSync(join(scratch, "cluster.mjs"), `
import { writeFileSync } from "node:fs";
import { connect } from "virtax";
import { control, Failed } from "virtax/testing";
import { allow } from "${onlyFake}";
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref());
const until = async (done) => { while (!done()) await pause(5); };
const log = [], streams = new Set(), asks = [], says = new Map(), pasts = new Map(), looked = new Set();
const given = (value) => (value === undefined || value === null ? null : Number(value));
const plane = await control({ handlers: {
  "Cluster.Events": async (call) => {
    const { machine, follow } = call.request, after = given(call.request.after);
    if (machine) {
      await until(() => pasts.has(machine));
      const past = pasts.get(machine);
      for (const [nth, what] of (typeof past === "function" ? past() : past).entries()) {
        if (what === "breaks") throw new Failed("unavailable", "the connection was lost");
        if (nth + 1 > (after ?? 0)) call.write({ at: nth + 1, time: { seconds: 1 }, ...what });
      }
      if (follow !== false) await new Promise((resolve) => call.on("cancelled", resolve));
      return;
    }
    asks.push(after);
    for (const event of log) if (after !== null && event.at > after) call.write(event);
    await new Promise((resolve, reject) => {
      const stream = { call, cut: () => { streams.delete(stream); reject(new Failed("unavailable", "the connection was lost")); } };
      streams.add(stream);
      call.on("cancelled", () => { streams.delete(stream); resolve(); });
    });
  },
  "Machine.Get": async ({ request: { machine: id } }) => {
    looked.add(id);
    await until(() => says.has(id));
    const { from: _, called_off: __, ...machine } = template, own = says.get(id);
    return { ...machine, id, ...(typeof own === "function" ? own() : own) };
  },
} });
allow(plane.server.port);
plane.state.controls[0].at = "control.invalid";
process.env.VIRTAX_API = "127.0.0.1:" + plane.server.port;
const client = await connect({ endpoint: process.env.VIRTAX_API, apiKey: "another-key" });
const boot = await client.disk.create({ size: 2 ** 30 }, { wait: true });
const { id: model } = await client.machine.create({ from: { kind: "oci", disk: boot.id }, command: ["node"], cpus: 1, memory: 2 ** 28 });
const template = plane.state.machines.get(model);

const say = (at, what) => { const event = { at, time: { seconds: at }, ...what }; log.push(event); for (const { call } of streams) call.write(event); };
/** The stream is lost. What is said before the next one opens is only in the log. */
const cut = async () => { await pause(150); for (const { cut } of [...streams]) cut(); };
let openings = 0;
const opened = async () => { openings++; await until(() => asks.length >= openings && streams.size > 0); };
const captured = (point, of) => ({ point_captured: { point, of } }), created = (machine) => ({ machine_created: { machine } });
const elected = { leader_elected: { node: "control-1" } }, phase = (machine, from, to) => ({ machine_phase: { machine, from, to } });
const starting = { phase: "PHASE_STOPPED", wanted: "PHASE_RUNNING" }, from = (point) => ({ ...starting, from: point });
const ran = (machine) => [created(machine), phase(machine, "PHASE_STOPPED", "PHASE_RUNNING"), phase(machine, "PHASE_RUNNING", "PHASE_STOPPED")];

const plays = {
  // Position 5 has three events and position 7 has two, and the stream is lost after the first of each.
  shared: async () => {
    for (const [id, point] of [["mch_b", "pnt_2"], ["mch_c", "pnt_1"], ["mch_d", "pnt_1"], ["mch_e", "pnt_2"]]) says.set(id, from(point));
    await opened();
    say(5, captured("pnt_1", "mch_a"));
    await cut();
    say(5, captured("pnt_2", "mch_a"));
    say(5, created("mch_b"));
    say(6, created("mch_c"));
    await opened();
    await until(() => looked.has("mch_c"));
    say(7, created("mch_d"));
    await until(() => looked.has("mch_d"));
    await cut();
    say(7, created("mch_e"));
    await opened();
  },
  // What happened at 5 to 8 is no longer in the log when the stream is asked for again.
  forgotten: async () => {
    says.set("mch_b", from("pnt_2"));
    says.set("mch_c", from("pnt_3"));
    await opened();
    say(5, captured("pnt_1", "mch_a"));
    await cut();
    log.length = 0;
    if (process.env.SAME_PLACE) say(5, elected);
    say(9, elected);
    say(10, created("mch_b"));
    await opened();
    say(11, captured("pnt_3", "mch_a"));
    say(12, created("mch_c"));
  },
  // All of these are starting and name no point.
  past: async () => {
    const machines = {
      mch_anew: [created("mch_anew")],
      mch_renamed: [created("mch_renamed"), { changed: { of: "OF_MACHINE", id: "mch_renamed" } }, captured("pnt_8", "mch_renamed")],
      mch_again: ran("mch_again"),
      mch_moved: [created("mch_moved"), { machine_moved: { machine: "mch_moved", from: "worker-1", to: "worker-2" } }],
      mch_off: [created("mch_off"), { machine_called_off: { machine: "mch_off", doing: "DOING_START", why: "its point failed" } }],
      mch_forgotten: [],
      mch_half: [phase("mch_half", "PHASE_RUNNING", "PHASE_STOPPED")],
      mch_unread: ["breaks"],
      mch_cut: [created("mch_cut"), "breaks"],
    };
    await opened();
    for (const [nth, [id, past]] of Object.entries(machines).entries()) {
      says.set(id, starting);
      pasts.set(id, past);
      say(nth + 1, created(id));
    }
  },
  // A fork that starts, runs, stops and is started again as soon as anything was asked about it.
  meanwhile: async () => {
    let asked = false;
    const first = (before, later) => () => { const answer = asked ? later : before; asked = true; return answer; };
    says.set("mch_b", first(from("pnt_1"), starting));
    pasts.set("mch_b", first([created("mch_b")], ran("mch_b")));
    await opened();
    say(5, captured("pnt_1", "mch_a"));
    say(6, created("mch_b"));
  },
};
plays[process.env.PLAY]().then(() => writeFileSync(process.env.FACTS, JSON.stringify(asks)));
`);
symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(scratch, "node_modules"));

let played = 0;
/** Plays it until each of these machines has its line, and gives the lines, what went to stderr, and what the stream was asked for. */
async function play(name: string, machines: string[], env: Record<string, string> = {}): Promise<{ lines: Record<string, string>; err: string; asks: (number | null)[] }> {
  const nth = ++played, facts = join(scratch, `facts-${nth}.json`), left = join(scratch, `left-${nth}.txt`);
  const { FORKEX_SERVICE: _, ...rest } = process.env;
  const child = spawn(process.execPath, ["--no-warnings", "--import", onlyFake, "--import", join(scratch, "cluster.mjs"), cli, "watch"], { env: { ...rest, VIRTAX_API_KEY: "a-test-key", PLAY: name, FACTS: facts, LEFT: left, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "", err = "";
  child.stdout.setEncoding("utf8").on("data", (part: string) => { out += part; });
  child.stderr.setEncoding("utf8").on("data", (part: string) => { err += part; });
  const over = new Promise((resolve) => child.once("close", resolve)), of = (id: string): string[] => out.split("\n").filter((line) => line.startsWith(`${id} `));
  for (const until = performance.now() + 20_000; performance.now() < until && !(existsSync(facts) && machines.every((id) => of(id).length > 0));) await new Promise((resolve) => setTimeout(resolve, 25));
  // Long enough for a line that should not come.
  await new Promise((resolve) => setTimeout(resolve, 300));
  child.kill("SIGKILL");
  await over;
  assert.equal(existsSync(left) ? readFileSync(left, "utf8") : "", "", "it wanted to leave the fake");
  assert.deepEqual(machines.map((id) => [id, of(id).length]), machines.map((id) => [id, 1]), `each has one line: ${(out + err).slice(0, 600)}`);
  assert.equal(out.trim().split("\n").length, machines.length, "and nothing else has one");
  return { lines: Object.fromEntries(machines.map((id) => [id, of(id)[0]!.slice(id.length + 1)])), err, asks: JSON.parse(readFileSync(facts, "utf8")) as (number | null)[] };
}
const missed = /\bmissed\b/i;

test("LI4: a stream that is lost between the events of one position misses none of them, and tells none twice", { timeout: 40_000 }, async () => {
  const { lines, err, asks } = await play("shared", ["mch_b", "mch_c", "mch_d", "mch_e"]);
  assert.deepEqual(lines, { mch_b: "came from mch_a at pnt_2", mch_c: "came from mch_a at pnt_1", mch_d: "came from mch_a at pnt_1", mch_e: "came from mch_a at pnt_2" });
  assert.equal(asks[0], null, "it begins at what happens now");
  assert.ok(asks[1]! < 5 && asks[2]! < 7, `it went on after ${asks.slice(1).join(" and ")}`);
  assert.doesNotMatch(err, missed, "nothing was missed, so nothing is said to be");
});

for (const [what, env] of [["is not in the log any more", {}], ["now has another event", { SAME_PLACE: "yes" }]] as [string, Record<string, string>][]) {
  test(`LI4: when the last position it saw ${what}, it says that it missed events, and a fork from a point of that time is unknown`, { timeout: 40_000 }, async () => {
    const { lines, err } = await play("forgotten", ["mch_b", "mch_c"], env);
    assert.match(lines["mch_b"]!, /^unknown\b/);
    assert.equal(lines["mch_c"], "came from mch_a at pnt_3", "what is seen after that counts again");
    assert.match(err, missed);
  });
}

test("LI3: a machine that names no point is made anew only if nothing in its own past says otherwise", { timeout: 40_000 }, async () => {
  const doubtful = ["mch_again", "mch_moved", "mch_off", "mch_forgotten", "mch_half", "mch_unread", "mch_cut"];
  const { lines } = await play("past", ["mch_anew", "mch_renamed", ...doubtful]);
  assert.deepEqual([lines["mch_anew"], lines["mch_renamed"]], ["made anew", "made anew"]);
  for (const id of doubtful) assert.match(lines[id]!, /^unknown\b/, id);
});

test("LI3: a fork that runs, stops and starts again while it is asked about is not said to be made anew", { timeout: 40_000 }, async () => {
  const { lines } = await play("meanwhile", ["mch_b"]);
  assert.match(lines["mch_b"]!, /^(came from mch_a at pnt_1$|unknown\b)/);
});
