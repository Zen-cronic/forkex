// A recording of a run on several workers: what is read out of a collector's file, and the report that it gives again.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Collector } from "../src/core/collector.ts";
import { Station } from "../src/core/station.ts";
import { entriesOf, type Collected } from "../src/live/entries.ts";
import { agree, bearsOut, misplaced, replayed, restsOn, type Declared } from "../src/live/replay.ts";
import { Memory, type Cluster } from "./workers.ts";

const scratch = mkdtempSync(join(tmpdir(), "forkex-entries-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** Two workers, one machine on each in the run "r", and another run in between. The clock is far ahead at the end, so that all is heard. */
function recorded(name: string, also: (stations: Record<string, Station>, first: Memory) => void = () => {}) {
  const file = join(scratch, `${name}.db`), time = { now: 1_800_000_000_000 }, now = (): number => (time.now += 5);
  const collector = new Collector(file, { now }), stations: Record<string, Station> = { east: new Station(":memory:", { worker: "east", now }), west: new Station(":memory:", { worker: "west", now }) };
  const workers = { tell: (worker: string, machine: string, path: string, body: string) => stations[worker]!.tell(machine, path, body) } as unknown as Cluster;
  const declared: Declared[] = [];
  const expect = (machine: string, from: string | null): void => {
    const one = from === null ? { machine, from } : { machine, from, at: now() };
    declared.push({ expect: [one] });
    collector.expect("r", [one]);
  };
  const first = new Memory(workers, "A"), other = new Memory(workers, "O", "another");
  expect("A", null);
  first.call("east");
  other.call("east");
  const copy = first.copy("B");
  expect("B", "A");
  other.call("west");
  copy.call("west");
  first.call("east");
  also(stations, first);
  copy.close("west");
  first.close("east");
  time.now += 60_000;
  for (const [worker, station] of Object.entries(stations)) {
    const entries = station.entries(0, 1_000);
    collector.take({ journal: station.journal, worker }, entries, station.now(), entries.length);
  }
  return { file, collector, declared };
}

test("the entries of one run, printed beside the file while the collector runs, give its report again", () => {
  const { file, collector, declared } = recorded("plain"), report = collector.report("r");
  assert.deepEqual([report.verdict, report.count], ["VERIFIED", 3]);
  const program = new URL("../src/live/entries.ts", import.meta.url).pathname;
  const { journals, entries } = JSON.parse(execFileSync(process.execPath, ["--no-warnings", program, file, "r"], { encoding: "utf8" })) as Collected;
  assert.ok(entries.length > 0 && entries.every(({ machine }) => machine !== "O"), "nothing of the other run");
  assert.ok(bearsOut("r", { declared, entries }, { journals, report }));
  for (const at of entries.keys()) assert.ok(!agree(replayed("r", { declared, journals, entries: entries.toSpliced(at, 1) }), report), `without entry ${at}`);
});

test("a request that a limit refused is recorded with the run, and keeps it UNVERIFIED in the recording too", () => {
  const tooLong = (run: string): string => JSON.stringify({ run, epoch: null, last: 0, nonce: "n".repeat(600), name: "chat", input: "h", missed: 0, open: [], seen: {}, attempt: 1 });
  const named = recorded("named", ({ east }) => {
    for (const run of ["r", "another"]) assert.throws(() => east!.tell("A", "/forkex/claim", tooLong(run)));
  });
  const ofNone = recorded("of-none", ({ west }) => west!.overflowed("B", "/forkex/claim", '{"nonce":"', "the request is larger than 16 MiB"));
  for (const { file, collector, declared } of [named, ofNone]) {
    const report = collector.report("r"), { journals, entries } = entriesOf(file, "r");
    assert.equal(report.verdict, "UNVERIFIED");
    assert.equal(entries.filter(({ path }) => path === "/forkex/refused").length, 1);
    assert.ok(bearsOut("r", { declared, entries }, { journals, report }));
    assert.equal(replayed("r", { declared, journals, entries: entries.filter(({ path }) => path !== "/forkex/refused") }).problems.some(({ kind }) => kind === "missed"), false);
  }
});

const refusedOnes = (entries: Collected["entries"]): string[] => entries.filter(({ path }) => path === "/forkex/refused").map(({ machine }) => machine);
/** The run goes over three workers, and there is a fourth. `refuse` is told of a request that was too large to tell its run. */
const overThree = (name: string, refuse: (overflowed: (worker: string, machine: string) => void) => void) => recorded(name, (stations, first) => {
  const { east } = stations;
  for (const worker of ["north", "south"]) stations[worker] = new Station(":memory:", { worker, now: () => east!.now() });
  first.call("north");
  refuse((worker, machine) => stations[worker]!.overflowed(machine, "/forkex/claim", '{"nonce":"', "the request is larger than 16 MiB"));
});
for (const [what, on, by, counts] of [
  ["a worker that the run never touched", "south", "Z", false],
  ["one of the run's workers, by a machine of another run", "north", "Z", true],
  ["another worker, by a machine of the run", "south", "B", true],
] as const) {
  test(`a refusal that names no run, on ${what}, is ${counts ? "" : "not "}in the recording, as it is ${counts ? "" : "not "}in the report`, () => {
    const { file, collector, declared } = overThree(`${on}-${by}`, (overflowed) => overflowed(on, by)), report = collector.report("r"), all = entriesOf(file, "r"), journals = restsOn(report, all);
    assert.deepEqual([report.workers!.map(({ worker }) => worker), report.count], [["east", "north", "west"], 4]);
    assert.deepEqual([report.verdict, report.problems.map(({ kind }) => kind)], counts ? ["UNVERIFIED", ["missed"]] : ["VERIFIED", []]);
    assert.deepEqual(refusedOnes(all.entries), counts ? [by] : []);
    assert.equal(journals.some(({ worker }) => worker === "south"), counts && on === "south");
    assert.equal(misplaced(journals, all.entries), undefined);
    assert.ok(bearsOut("r", { declared, entries: all.entries }, { journals, report }));
  });
}

test("a refusal for all runs whose names begin alike is recorded with its journal, wherever it was", () => {
  const { file, collector, declared } = overThree("alike", () => {}), journal = "s".repeat(8);
  const refusal = (prefix: string) => ({ at: 1, machine: "Z", path: "/forkex/refused" as const, body: JSON.stringify({ prefix, why: "no room" }) });
  // An empty one stands for every run, and is not the same as none.
  collector.take({ journal, worker: "beyond" }, [{ n: 1, ...refusal("") }, { n: 2, ...refusal("other") }]);
  const report = collector.report("r"), all = entriesOf(file, "r"), journals = restsOn(report, all);
  assert.equal(report.problems.filter(({ kind }) => kind === "missed").length, 1);
  assert.deepEqual(all.entries.filter((entry) => entry.journal === journal).map(({ n }) => n), [1]);
  assert.equal(journals.length, 4);
  assert.equal(misplaced(journals, all.entries), undefined);
  assert.ok(bearsOut("r", { declared, entries: all.entries }, { journals, report }));
});

test("a claim that was granted nothing is told apart from what has nothing to say", () => {
  const { file, collector } = recorded("granted"), journal = "j".repeat(8);
  const claim = JSON.stringify({ run: "g", epoch: null, last: 0, nonce: "a-nonce", name: "chat", input: "h", missed: 0, open: [], seen: {}, attempt: 1 });
  collector.take({ journal, worker: "south" }, [undefined, null, 0, 7].map((granted, index) => ({ n: index + 1, at: 1, machine: "G", path: "/forkex/claim" as const, body: claim, ...(granted === undefined ? {} : { granted }) })));
  assert.deepEqual(entriesOf(file, "g").entries.map((entry) => ("granted" in entry ? entry.granted : "none")), ["none", null, 0, 7]);
});

test("a short run on a worker with a long history is worked out from its own entries alone (Y6)", () => {
  const { file, collector, declared } = recorded("long"), report = collector.report("r"), { journals, entries } = entriesOf(file, "r");
  // Every journal went on for a million million entries before the run began. To go through them would take an hour or more.
  const further = 1_000_000_000_000, later = (seen: Record<string, number>): Record<string, number> => Object.fromEntries(Object.entries(seen).map(([journal, n]) => [journal, n + further]));
  const long = {
    declared,
    journals: journals.map((one) => ({ ...one, through: one.through + further })),
    entries: entries.map((entry) => { const said = JSON.parse(entry.body); return { ...entry, n: entry.n + further, body: JSON.stringify("seen" in said ? { ...said, seen: later(said.seen) } : said) }; }),
  };
  const before = process.memoryUsage().heapUsed, start = performance.now(), again = replayed("r", long);
  assert.deepEqual([again.verdict, again.count, again.workers!.map(({ has }) => has > further)], ["VERIFIED", 3, [true, true]]);
  assert.ok(performance.now() - start < 20_000, `it took ${performance.now() - start} ms`);
  assert.ok(process.memoryUsage().heapUsed - before < 50_000_000);
  assert.ok(agree(replayed("r", { declared, journals, entries }), report));
});
