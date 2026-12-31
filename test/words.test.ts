// The words that a first-time reader sees: a call, a point that was saved, a copy. Fields of the JSON keep their names.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Ledger, type ClaimRequest, type Report } from "../src/core/ledger.ts";
import { agree } from "../src/live/replay.ts";
import { neverCopied } from "./memory-of.ts";
import { Cluster, Memory } from "./workers.ts";

const root = join(import.meta.dirname, ".."), old = /captur|operation|in flight|barrier/i;

// The problems of a ledger

let drawn = 0;
const nonce = (): string => `nonce-${++drawn}`;
const claim = (ledger: Ledger, machine: string, epoch: string | null, last: number, more: Partial<ClaimRequest> = {}) =>
  ledger.claim(machine, { run: "r", epoch, last, nonce: nonce(), name: "chat", input: "h", missed: 0, open: [], ...more });
const granted = (...asked: Parameters<typeof claim>): { epoch: string; seq: number } => {
  const answer = claim(...asked);
  return "granted" in answer ? answer.granted : assert.fail("control: a claim in the machine's own epoch is granted");
};
const settle = (ledger: Ledger, machine: string, at: { epoch: string; seq: number }, response: string | null, more: object = {}) =>
  ledger.settle(machine, { run: "r", ...at, current: at.epoch, last: at.seq, nonce: nonce(), outcome: "ok", response, ...more });
const details = (ledger: Ledger, kind: string): string[] => ledger.report("r").problems.filter((one) => one.kind === kind).map(({ detail }) => detail);

test("a call that a point was saved in is said so, for the copy whose request failed and for the one that says nothing", () => {
  const ledger = new Ledger(":memory:"), at = granted(ledger, "a", null, 0), id = `${at.epoch}#1`;
  settle(ledger, "a", at, "one");
  settle(ledger, "b", at, null, { outcome: "error" });
  ledger.present("c", { run: "r", epoch: at.epoch, last: 1, nonce: nonce(), ...neverCopied, missed: 0, open: [id] });
  assert.deepEqual(details(ledger, "uncertain"), [
    `the point was saved during ${id}, and b cannot tell whether that call reached the provider`,
    `the point was saved during ${id}, and c has not said what came of that call`,
  ]);
});

test("a call without an end, and calls that the ledger missed, are said in words that need no other", () => {
  const ledger = new Ledger(":memory:"), one = granted(ledger, "a", null, 0);
  granted(ledger, "a", one.epoch, 1, { missed: 1 });
  assert.deepEqual(details(ledger, "unsettled"), [1, 2].map((seq) => `${one.epoch}#${seq} (chat) was registered, and nobody said what came of it`));
  assert.deepEqual(details(ledger, "missed"), [`1 call of ${one.epoch} ran with the ledger out of reach`]);
  granted(ledger, "a", one.epoch, 2, { missed: 3 });
  assert.ok(details(ledger, "missed").includes(`3 calls of ${one.epoch} ran with the ledger out of reach`));
  ledger.forking("r", { id: "fork-1", source: "a", count: 1 });
  ledger.forking("r", { id: "fork-2", source: "a", count: 2 });
  assert.deepEqual(details(ledger, "forking").map((detail) => / into (.*?) was /.exec(detail)?.[1]), ["1 machine", "2 machines"]);
});

test("a worker that is behind is said to be, by how far its ledger is here and how far the run needs it", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a");
  cluster.expect("r", ["a", null]);
  memory.call("two");
  memory.call("one");
  memory.close("one");
  cluster.deliver("one");
  cluster.deliver("two", { most: 1 });
  const [absent] = cluster.report().problems.filter(({ kind }) => kind === "absent");
  assert.match(absent!.detail, /^two, journal \w{8}, has handed over its ledger up to entry 1, and the run needs it up to entry 2, and called last at /);
});

test("no text of the ledger or the collector has a word that only the program knows", () => {
  for (const file of ["ledger", "collector"]) {
    const code = readFileSync(join(root, `src/core/${file}.ts`), "utf8").replace(/\/\*.*?\*\//gs, "").replace(/^\s*\/\/.*$/gm, "");
    const texts = [...code.matchAll(/`[^`]*`|"[^"\n]*"/g)].map(([text]) => text.replace(/\$\{[^}]*\}/g, "")).filter((text) => text.includes(" ") && !/\b(SELECT|INSERT|UPDATE|DELETE|CREATE|PRAGMA)\b/.test(text));
    assert.ok(texts.length > 8, "control: the texts were found");
    assert.deepEqual(texts.filter((text) => old.test(text) || /\((e?s|ies)\)/.test(text)), [], file);
  }
});

// Runs that were recorded before

const saying = (detail: string, kind = "uncertain"): Report => ({ run: "r", verdict: "UNVERIFIED", count: 0, operations: [], epochs: [], machines: [], carried: [], problems: [{ kind, detail }] }) as unknown as Report;
test("a report that was recorded with the words of before agrees with the same one in today's words, and with no other", () => {
  const id = "r/mch_a/0123456789abcdef01234567";
  for (const [before, now] of [
    [`${id}#2 (chat) was claimed and never settled`, `${id}#2 (chat) was registered, and nobody said what came of it`],
    [`${id}#2 was in flight at a capture, and mch_b cannot tell whether its copy reached the provider`, `the point was saved during ${id}#2, and mch_b cannot tell whether that call reached the provider`],
    [`${id}#2 was unsettled in the memory of mch_b, which has not said what came of its copy`, `the point was saved during ${id}#2, and mch_b has not said what came of that call`],
    [`1 operation(s) of ${id} ran with the ledger out of reach`, `1 call of ${id} ran with the ledger out of reach`],
    [`12 operation(s) of ${id} ran with the ledger out of reach`, `12 calls of ${id} ran with the ledger out of reach`],
    ["worker-1, journal 7aa0a8da, has handed over 1 of the 2 entries that the run needs, and called last at 2026-12-30T21:05:12.194Z", "worker-1, journal 7aa0a8da, has handed over its ledger up to entry 1, and the run needs it up to entry 2, and called last at 2026-12-30T21:06:00.000Z"],
    ["worker-1, journal 7aa0a8da, has handed over 1 of the 2 entries of its ledger that the run needs, and called last at 2026-12-30T21:05:12.194Z", "worker-1, journal 7aa0a8da, has handed over its ledger up to entry 1, and the run needs it up to entry 2, and called last at 2026-12-30T21:06:00.000Z"],
  ] as const) {
    assert.ok(agree(saying(before), saying(now)) && agree(saying(now), saying(before)), before);
    assert.ok(!agree(saying(before, "unsettled"), saying(now, "missed")), "another kind");
    for (const [from, to] of [["mch_a", "mch_z"], ["mch_b", "mch_z"], ["#2", "#3"], ["7aa0a8da", "7aa0a8db"], ["1 of the 2", "0 of the 2"], ["1 of the 2", "1 of the 3"]] as const) if (before.includes(from)) assert.ok(!agree(saying(before.replace(from, to)), saying(now)), `${from} is ${to}`);
  }
  assert.ok(!agree(saying("all is well"), saying(`${id}#2 (chat) was registered, and nobody said what came of it`)));
});

// The command

const servers: Server[] = [];
after(() => { for (const server of servers) server.close(); });
async function printed(report: object, ...args: string[]): Promise<string> {
  const server = createServer((_, response) => response.end(JSON.stringify(report)));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return new Promise((resolve) => void execFile(process.execPath, [join(root, "src/cli.ts"), ...args, "--service", `http://127.0.0.1:${(server.address() as AddressInfo).port}`], { timeout: 20_000 }, (_error, out) => resolve(out)));
}
const made = (machine: string, seq: number, response: string | null, name = "chat") => ({ epoch: `r/${machine}/0123456789ab`, seq, machine, name, outcome: "ok", response, from: null });
const epoch = (machine: string, parent: string | null, at: number | null) => ({ id: `r/${machine}/0123456789ab`, machine, parent, at, closed: 1, operations: 1, lacks: [] });
const rolled = {
  run: "r", verdict: "VERIFIED", count: 4, problems: [], carried: [],
  operations: [made("mch_a", 1, "msg-1"), made("mch_a", 2, "msg-2"), made("mch_a", 10, null, "embed it"), made("mch_b", 1, "msg-4")],
  epochs: [epoch("mch_a", null, null), epoch("mch_b", "r/mch_a/0123456789ab", 1)],
  machines: [{ machine: "mch_a", from: null, replaces: null }, { machine: "mch_b", from: "mch_a", replaces: "mch_a" }],
};

test("the count of a report is of calls, and of one call when it is one", async () => {
  for (const [count, words] of [[0, "0 calls"], [1, "1 call"], [2, "2 calls"]] as const) assert.equal(await printed({ ...rolled, count }, "report", "r"), `VERIFIED: ${words}\n`);
});

test("forkex undone names its columns, and says which of its machine's calls each one is", async () => {
  const lines = [
    "2 undone calls",
    "  Call                     Name      Machine  Its call no.  ID of the answer",
    "  r/mch_a/0123456789ab#2   chat      mch_a    2             msg-2",
    "  r/mch_a/0123456789ab#10  embed it  mch_a    10            no answer id",
  ];
  assert.deepEqual((await printed(rolled, "undone", "r")).trimEnd().split("\n"), lines);
  assert.deepEqual((await printed(rolled, "undone", "r", "mch_b")).trimEnd().split("\n"), lines);
  assert.equal(await printed({ ...rolled, operations: rolled.operations.slice(0, 1) }, "undone", "r"), "0 undone calls\n");
  assert.deepEqual(JSON.parse(await printed(rolled, "undone", "r", "--json")), { sure: true, undone: rolled.operations.slice(1, 3) });
});

test("a report over several workers says of each whether its ledger is here, and nothing that sounds like calls", async () => {
  const heard = Date.UTC(2026, 11, 30, 21, 5, 12, 194), at = "last heard 2026-12-30T21:05:12.194Z";
  const worker = (name: string, has: number, needs: number) => ({ journal: `${name}0000000`, worker: name, has, needs, heard });
  const lines = async (more: object): Promise<string[]> => (await printed({ ...rolled, count: 5, until: null, quiet: [], ...more }, "report", "r")).trimEnd().split("\n");
  assert.deepEqual(await lines({ workers: [worker("w0", 7, 7), worker("w1", 9, 8)] }), ["VERIFIED: 5 calls", `  w0 (w0000000): all of its ledger is here, ${at}`, `  w1 (w1000000): all of its ledger is here, ${at}`]);
  const problems = [{ kind: "absent", detail: "w1 is behind" }];
  assert.deepEqual(await lines({ verdict: "UNVERIFIED", problems, workers: [worker("w0", 7, 7), worker("w1", 3, 4), worker("w2", 0, 4)] }), [
    "UNVERIFIED: 5 calls", "  absent: w1 is behind", `  w0 (w0000000): nothing of its ledger is known to be missing, ${at}`,
    `  w1 (w1000000): a part of its ledger is missing, ${at}`, `  w2 (w2000000): a part of its ledger is missing, ${at}`,
  ]);
});

test("a worker whose entries arrived with a gap has a part missing, and the line gives no number", async () => {
  const cluster = await Cluster.of("one", "two"), memory = new Memory(cluster, "a"), { journal } = cluster.at("one");
  const hand = (...numbers: number[]): unknown => cluster.collector.take({ journal, worker: "one" }, cluster.at("one").entries(0).filter(({ n }) => numbers.includes(n)));
  cluster.expect("r", ["a", null]);
  memory.call("one");
  memory.call("one");
  memory.close("two");
  cluster.deliver("two");
  hand(3);
  hand(1, 4);
  const report = cluster.report(), { has, needs } = report.workers.find((one) => one.journal === journal)!;
  assert.deepEqual([has, needs], [1, 4], "control: one entry is missing, and the fields differ by three");
  assert.match(report.problems.find(({ kind }) => kind === "absent")!.detail, /has handed over its ledger up to entry 1, and the run needs it up to entry 4, /, "entries 3 and 4 are here too, so nothing is counted");
  const line = (await printed(report, "report", "r")).split("\n").find((one) => one.startsWith(`  one (${journal.slice(0, 8)}): `));
  assert.match(line ?? "", /^ {2}one \(\w{8}\): a part of its ledger is missing, last heard \S+$/);
  assert.deepEqual(JSON.parse(await printed(report, "report", "r", "--json")).workers, report.workers);
});

test("the printed examples of the README, the guide and the page have the words of the command", () => {
  for (const file of ["README.md", "docs/USING.md", "docs/RESULTS.md", "site/public/index.html"]) {
    const text = readFileSync(join(root, file), "utf8");
    assert.doesNotMatch(text, /operation\(s\)|\| Capture \||operation for a wrapped|An operation is|claimed and never settled|in flight/i, file);
  }
});
