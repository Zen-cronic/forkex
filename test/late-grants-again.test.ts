// L10 to L13: a copy that has its own answer where its source gave two, a settlement that is sent again after the owner's
// with the same nonce, which grants the random test may count as late, and the line separators in what the CLI prints.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { Ledger, type Report } from "../src/core/ledger.ts";
import { loadMemoryOf, loadUndoneIn, type Told } from "./memory-of.ts";
import type { Pending, Process } from "./process.ts";
import { World } from "./world.ts";

const told = (ledger: Ledger): Told => ledger.report("r") as Told;
interface At { epoch: string; seq: number }

/** Machines that speak to the ledger by hand. A has one call, which every other machine found open in its memory. */
class ByHand {
  readonly ledger = new Ledger(":memory:", () => ++this.#clock);
  readonly first: At;
  readonly epochs = new Map<string, string>();
  #clock = 0;
  #drawn = 0;

  constructor(...copies: (readonly [machine: string, from: string])[]) {
    this.ledger.expect("r", [{ machine: "A", from: null }]);
    this.first = (this.#claim("A", null, 0) as { granted: At }).granted;
    this.epochs.set("A", this.first.epoch);
    for (const [machine, from] of copies) {
      this.ledger.expect("r", [{ machine, from, at: ++this.#clock }]);
      const source = this.epochs.get(from)!;
      this.epochs.set(machine, (this.#claim(machine, source, from === "A" ? 1 : 0) as { forked: { epoch: string } }).forked.epoch);
    }
  }
  nonce(): string {
    return `nonce-of-this-test-${++this.#drawn}`;
  }
  #claim(machine: string, epoch: string | null, last: number): object {
    return this.ledger.claim(machine, { run: "r", epoch, last, nonce: this.nonce(), name: "chat", input: "h", missed: 0, open: machine === "A" ? [] : [this.open] });
  }
  get open(): string {
    return `${this.first.epoch}#${this.first.seq}`;
  }
  /** The machine says what came of A's call. */
  settle(machine: string, response: string | null, nonce = this.nonce(), outcome: "ok" | "error" = "ok"): string {
    const current = this.epochs.get(machine)!;
    return this.ledger.settle(machine, { run: "r", ...this.first, current, last: machine === "A" ? 1 : 0, nonce, outcome, response }).settled;
  }
  close(): void {
    for (const [machine, epoch] of this.epochs) {
      const last = told(this.ledger).operations.filter((one) => one.epoch === epoch).length;
      this.ledger.present(machine, { run: "r", epoch, last, nonce: this.nonce(), missed: 0, open: [], came: null });
    }
  }
}

// L10

/** Who is sure, in a VERIFIED run where each of these machines settled A's call with these answers. */
async function sure(w: ByHand, answers: Record<string, string[]>): Promise<Record<string, boolean>> {
  const memoryOf = await loadMemoryOf();
  for (const [machine, all] of Object.entries(answers)) for (const answer of all) w.settle(machine, answer);
  w.close();
  const report = told(w.ledger);
  assert.deepEqual([report.verdict, report.problems], ["VERIFIED", []], "control: the verdict stays what it was");
  return Object.fromEntries(report.machines.map(({ machine }) => {
    const said = memoryOf(report, machine);
    if (!said.sure) assert.match(said.why, /two different answers/);
    return [machine, said.sure];
  }));
}
for (const own of ["z", "y", "x", "v"]) {
  test(`L10: a copy that answers ${own} is not sure when its source answered y and then z`, async () => {
    assert.deepEqual(await sure(new ByHand(["B", "A"], ["C", "B"]), { A: ["x"], B: ["y", "z"], C: [own] }), { A: true, B: false, C: false });
  });
}
test("L10 (derived): nor is a copy of that copy, with an answer of its own", async () => {
  assert.deepEqual(await sure(new ByHand(["B", "A"], ["C", "B"], ["D", "C"]), { A: ["x"], B: ["y", "z"], C: ["v"], D: ["u"] }), { A: true, B: false, C: false, D: false });
});
test("L10 (derived): the two answers of a machine say nothing of its source, of a copy beside it or of that one's copies", async () => {
  const w = new ByHand(["B", "A"], ["C", "A"], ["D", "C"]);
  assert.deepEqual(await sure(w, { A: ["x"], B: ["y", "z"], C: ["z"], D: ["v"] }), { A: true, B: false, C: true, D: true });
});
test("L10 (derived): with one answer of its source, a copy with its own is sure", async () => {
  assert.deepEqual(await sure(new ByHand(["B", "A"], ["C", "B"]), { A: ["x"], B: ["y"], C: ["z"] }), { A: true, B: true, C: true });
});
test("L10 (derived): the run's undone calls are not sure either", async () => {
  const w = new ByHand(["B", "A"], ["C", "B"]);
  await sure(w, { A: ["x"], B: ["y", "z"], C: ["z"] });
  assert.equal((await loadUndoneIn())(told(w.ledger)).sure, false);
});

// L11

type Said = readonly [answer: string | null, outcome: "ok" | "error"];
for (const [answer, outcome] of [["x", "ok"], [null, "ok"], [null, "error"]] as Said[]) {
  const owner = `the owner's ${answer ?? "missing"} answer (${outcome})`;
  test(`L11: a copy's settlement sent again after ${owner} with the same nonce changes nothing`, () => {
    const w = new ByHand(["B", "A"]);
    assert.equal(w.settle("B", "y", "n"), "separate");
    assert.equal(w.settle("A", answer, "n", outcome), "recorded");
    w.close();
    const before = told(w.ledger);
    if (answer !== null) assert.deepEqual([before.verdict, before.count, before.problems], ["VERIFIED", 2, []], "control: as it is today");
    for (let n = 0; n < 2; n++) {
      w.settle("B", "y", "n");
      assert.deepEqual(told(w.ledger), before);
    }
    w.settle("A", answer, "n", outcome);
    assert.deepEqual(told(w.ledger), before, "nor does the owner's, sent again");
  });
}
test("L11: in the other order the two are a conflict, as they are today, and sent again they change nothing", () => {
  const w = new ByHand(["B", "A"]);
  assert.deepEqual([w.settle("A", "x", "n"), w.settle("B", "y", "n")], ["recorded", "conflict"]);
  w.close();
  const before = told(w.ledger);
  assert.deepEqual([before.verdict, before.problems.map(({ kind }) => kind)], ["UNVERIFIED", ["conflict"]]);
  for (const again of [["B", "y"], ["A", "x"], ["B", "y"]] as const) {
    w.settle(again[0], again[1], "n");
    assert.deepEqual(told(w.ledger), before);
  }
});
test("L11 (derived): so it is for a settlement that was accepted as the same request as another copy's", () => {
  const w = new ByHand(["B", "A"], ["C", "A"]);
  assert.deepEqual([w.settle("C", "y", "m"), w.settle("B", "y", "n"), w.settle("A", "x", "n")], ["separate", "copy", "recorded"]);
  w.close();
  const before = told(w.ledger);
  assert.equal(before.verdict, "VERIFIED", "control");
  w.settle("B", "y", "n");
  assert.deepEqual(told(w.ledger), before);
});
test("L11 (derived): and for the second of two answers", () => {
  for (const others of [[], ["C"]]) {
    const w = new ByHand(["B", "A"], ["C", "A"]);
    for (const other of others) w.settle(other, "z", "m");
    if (others.length === 0) w.settle("C", "w", "m");
    w.settle("B", "y", "k");
    w.settle("B", "z", "n");
    w.settle("A", "x", "n");
    w.close();
    const before = told(w.ledger);
    assert.equal(before.verdict, "VERIFIED", "control");
    w.settle("B", "z", "n");
    assert.deepEqual(told(w.ledger), before);
  }
});
test("L11 (derived): what this machine never had accepted is still a conflict", () => {
  for (const [what, earlier, now] of [
    ["another answer", [["B", "y", "n"]], ["B", "z", "n"]],
    ["the answer that another machine had accepted", [["C", "y", "m"]], ["B", "y", "n"]],
    ["the same answer that it sent with another nonce", [["B", "y", "m"]], ["B", "y", "n"]],
  ] as const) {
    const w = new ByHand(["B", "A"], ["C", "A"]);
    for (const [machine, answer, nonce] of earlier) assert.equal(w.settle(machine, answer, nonce), "separate");
    w.settle("A", "x", "n");
    assert.equal(w.settle(now[0], now[1], now[2]), "conflict", what);
    assert.deepEqual(told(w.ledger).problems.filter(({ kind }) => kind === "conflict").length, 1, what);
  }
});

// L12

const claims = (one: Pending): boolean => one.path.endsWith("/claim");
let fresh = 0;
/** A copy of the machine's memory now, which has the answers to these requests though nobody has read them. */
async function copied(w: World, from: string, machine: string, ...unread: number[]): Promise<Process> {
  const process = w.processes.get(from)!;
  const memory = await process.copy(() => `value-of-a-copy-${++fresh}`, false, (one) => unread.some((n) => process.pending.get(n) === one));
  await w.from({ ...await w.point(from), memory }, machine);
  return w.processes.get(machine)!;
}
/** The machine does a call from start to end, and leaves this answer unread. */
async function workBeside(w: World, machine: string, answer: string, unread: number): Promise<void> {
  const but = (one: Pending): boolean => w.processes.get(machine)!.pending.get(unread) !== one;
  await w.claim(machine);
  await w.run(machine, but);
  const [call] = w.waiting(machine, ({ kind }) => kind === "call");
  await w.processes.get(machine)!.take({ end: call!, value: answer, failed: false });
  await w.run(machine, but);
}
test("L12: a grant that was buffered at the capture and is read after the copy has learned its epoch is late", async () => {
  const w = new World();
  await w.work("A", "a1");
  const grant = await w.claim("A");
  w.reach("A", grant);
  const b = await copied(w, "A", "B", grant);
  await workBeside(w, "B", "b1", grant);
  assert.equal(b.late, 0);
  await w.hear("B", grant);
  assert.equal(b.late, 1);
  await w.finish("B", "b2");
  await w.work("B", "b3");
  assert.equal(b.late, 1, "and no grant after it");
});
test("L12: none is late when the copy reads its source's news of a fork after it has learned its own epoch", async () => {
  const w = new World();
  await w.work("A", "a1");
  await copied(w, "A", "B");
  const news = await w.claim("B");
  w.reach("B", news);
  assert.ok(w.sent.at(-1)!.answer.forked, "control: B is told that it is a fork");
  const c = await copied(w, "B", "C", news);
  await workBeside(w, "C", "c1", news);
  await w.hear("C", news);
  await w.run("C");
  await w.finish("C", "c2");
  const own = told(w.ledger).epochs.filter(({ machine }) => machine === "C").map(({ id }) => id);
  const granted = w.sent.filter(({ machine, answer }) => machine === "C" && answer.granted).map(({ answer }) => answer.granted.epoch as string);
  assert.deepEqual([granted.length, new Set(granted)], [2, new Set(own)], "control: both grants are of C's one epoch");
  assert.equal(c.late, 0);
});
test("L12: none is late when the copy has learned its epoch from its close", async () => {
  const w = new World();
  await w.work("A", "a1");
  const b = await copied(w, "A", "B");
  await w.close("B");
  await w.work("B", "b1");
  await w.work("B", "b2");
  assert.equal(w.sent.filter(({ machine, path, answer }) => machine === "B" && claims({ path } as Pending) && answer.forked).length, 0, "control: no claim told it");
  assert.equal(b.late, 0);
});

// L13

const raw = "first\u2028second\u2029third", escaped = "first\\u2028second\\u2029third";
const reports: Record<string, Report> = {
  bad: { run: "bad", verdict: "UNVERIFIED", count: 0, operations: [], epochs: [], machines: [], carried: [], problems: [{ kind: "silent", detail: raw }] },
  rolled: {
    run: "rolled", verdict: "VERIFIED", count: 1, problems: [], carried: [],
    operations: [{ epoch: "rolled/a", seq: 1, machine: "a", name: raw, outcome: "ok", response: raw, from: null }],
    epochs: [{ id: "rolled/a", machine: "a", parent: null, at: null, closed: 1, operations: 1, lacks: [] }, { id: "rolled/b", machine: "b", parent: "rolled/a", at: 0, closed: 1, operations: 0, lacks: [] }],
    machines: [{ machine: "a", from: null, replaces: null }, { machine: "b", from: "a", replaces: "a" }],
  },
};
let server: Server, service = "";
before(async () => {
  server = createServer((asked, answer) => {
    const report = reports[new URL(asked.url ?? "/", "http://service.invalid").searchParams.get("run") ?? ""];
    answer.writeHead(report ? 200 : 400, { "content-type": "application/json" }).end(JSON.stringify(report ?? { error: "refused" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  service = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => void server.close());
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const printed = (...args: string[]): Promise<string> => new Promise((resolve) => {
  execFile(process.execPath, [cli, ...args, "--service", service], { timeout: 20_000 }, (_error, out) => resolve(out));
});
test("L13: a line or paragraph separator is printed escaped, and --json keeps it", async () => {
  assert.equal(await printed("report", "bad"), `UNVERIFIED: 0 calls\n  silent: ${escaped}\n`);
  assert.equal(await printed("undone", "rolled"), `1 undone call\n  Call        ${"Name".padEnd(escaped.length)}  Machine  Its call no.  ID of the answer\n  rolled/a#1  ${escaped}  a        1             ${escaped}\n`);
  assert.deepEqual(JSON.parse(await printed("report", "bad", "--json")), reports["bad"]);
  const undone = JSON.parse(await printed("undone", "rolled", "--json")) as { undone: object[] };
  assert.deepEqual(undone.undone, reports["rolled"]!.operations);
});
