// What a gate remembers and for how long, by a clock that the test sets, and answers to a waiting claim that do not fit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Forkex } from "../src/client/index.ts";
import type { Report } from "../src/core/ledger.ts";
import { Station } from "../src/core/station.ts";
import { Gates } from "../src/service/gate.ts";

const claimPath = "/forkex/claim", settlePath = "/forkex/settle";
/** Gates, and a machine whose claims are granted with the numbers from 1. */
function setting() {
  let time = 0, seq = 0;
  /** Machines that the ledger has an epoch of. */
  const epochs = new Set<string>();
  const gates = new Gates({ now: () => time, report: () => ({ epochs: [...epochs].map((machine) => ({ machine })) }) as unknown as Report });
  const body = (nonce: string, open: string[] = []): string => JSON.stringify({ run: "r", epoch: "e", last: seq, nonce, name: "chat", input: "h", missed: 0, open });
  return {
    gates, body, pass: (ms: number): void => { time += ms; },
    granted: (machine: string, nonce: string, { waits = true, open = [], as }: { waits?: boolean; open?: string[]; as?: number } = {}): number => {
      const its = as ?? ++seq;
      gates.answer(machine, claimPath, body(nonce, open), { waits }, () => { epochs.add(machine); return { granted: { epoch: "e", seq: its } }; });
      return its;
    },
    settled: (machine: string, its: number): void => void gates.answer(machine, settlePath, JSON.stringify({ run: "r", epoch: "e", seq: its }), { waits: false }, () => ({ settled: "recorded" })),
    /** What a claim gets that the ledger would not grant. */
    claims: (machine: string, nonce: string): object | undefined => gates.answer(machine, claimPath, body(nonce), { waits: true }, () => undefined),
    close: (machine: string, id: string, ms = 60_000) => gates.close("r", JSON.stringify({ machine, id, for: ms })),
  };
}

for (const how of ["opened", "left to run out"]) test(`a gate that was ${how} says for 60 s how it ended, and is then unknown`, () => {
  const { gates, pass, granted, settled, close } = setting(), held = how === "opened";
  settled("a", granted("a", "n1"));
  assert.deepEqual(close("a", "g", 5_000), [200, { gate: "g", open: 0 }]);
  if (held) assert.deepEqual(gates.open("r", "g", "one"), [200, { gate: "g", held }]);
  else pass(5_000);
  pass(59_999);
  assert.deepEqual(gates.look("r", "g"), [200, { gate: "g", open: 0, held }]);
  assert.deepEqual(gates.open("r", "g", "one"), [200, { gate: "g", held }]);
  assert.equal(close("a", "g")[0], 409, "its id is not taken for a closed gate");
  pass(1);
  assert.equal(gates.look("r", "g")[0], 404);
  assert.equal(gates.open("r", "g")[0], 404);
  assert.equal(close("a", "g")[0], 200);
});

test("the same id for another machine closes nothing", () => {
  const { claims, granted, close } = setting();
  granted("a", "n1");
  granted("b", "n2");
  assert.equal(close("a", "g")[0], 200);
  assert.equal(close("b", "g")[0], 409);
  assert.equal(claims("b", "n3"), undefined);
});

test("asking about a gate that was opened says nothing for the next one", () => {
  const { gates, granted, settled, close } = setting(), names = (open: string[]): unknown => gates.answer("a", "/forkex/present", JSON.stringify({ run: "r", open }), { waits: false }, () => ({ epoch: "e" }));
  const its = granted("a", "n1");
  close("a", "old");
  gates.open("r", "old");
  assert.deepEqual(close("a", "new"), [200, { gate: "new", open: 1 }]);
  settled("a", its);
  assert.deepEqual(gates.look("r", "old"), [200, { gate: "old", open: 0, held: true }]);
  names(["other#1"]);
  assert.deepEqual(gates.look("r", "new"), [200, { gate: "new", open: 1, held: true }]);
});

test("a call settled out of order, or named again later, is counted right", () => {
  const { gates, granted, settled, close } = setting(), its = Array.from({ length: 9 }, (_, nth) => granted("a", `n${nth}`)), open = (): unknown => (gates.look("r", "g")[1] as { open: number }).open;
  close("a", "g", 600_000);
  for (const [nth, seq] of [5, 3, 4, 9, 1, 7, 8, 2, 6].entries()) {
    settled("a", seq);
    settled("a", seq);
    assert.equal(open(), 8 - nth);
  }
  gates.answer("a", "/forkex/present", JSON.stringify({ run: "r", open: its.map((seq) => `e#${seq}`) }), { waits: false }, () => ({ epoch: "e" }));
  assert.equal(open(), 0);
  // An answer that was given before, to a claim that came twice.
  granted("a", "n3", { as: 4 });
  assert.deepEqual(gates.look("r", "g"), [200, { gate: "g", open: 0, held: true }]);
});

test("calls that are over are remembered in 20,000 stretches at most, and with one more there is no gate", () => {
  const { gates, granted, settled, close } = setting();
  settled("a", granted("a", "n1"));
  // None of them is next to another one.
  for (let nth = 1; nth < 20_000; nth++) settled("a", 2 * nth + 1);
  // Known to be open before the gate is closed, so that it ends is no reason by itself.
  const last = granted("a", "n2", { as: 100_001 });
  assert.deepEqual(close("a", "g"), [200, { gate: "g", open: 1 }]);
  assert.deepEqual(gates.look("r", "g"), [200, { gate: "g", open: 1, held: true }]);
  settled("a", last);
  assert.deepEqual(gates.look("r", "g"), [200, { gate: "g", open: 0, held: false }]);
  gates.open("r", "g");
  const [status, said] = close("a", "g2");
  assert.equal(status, 409);
  assert.match((said as { error: string }).error, /^a .*counted/);
});

test("of very many machines the ones heard last are known, and one with a closed gate stays known", () => {
  const { claims, granted, close } = setting();
  granted("first", "n1");
  granted("second", "n2");
  assert.equal(close("first", "g")[0], 200);
  for (let nth = 0; nth < 10_000; nth++) granted(`m${nth}`, "n");
  assert.deepEqual(claims("first", "n3"), { wait: 100 });
  for (let nth = 0; nth < 2; nth++) {
    const [status, said] = close("second", "g2");
    assert.equal(status, 409);
    assert.match((said as { error: string }).error, /^not all calls of second .* too many machines/);
    // What it says now doesn't bring back what it said before.
    granted("second", "n4");
  }
  assert.equal(close("m9999", "g3")[0], 200);
});

/** Gates over a real ledger, and what one machine says through them. */
function real() {
  const station = new Station(":memory:", { worker: "w" }), gates = new Gates({ report: (run) => station.report(run) }), epoch = { current: null as string | null };
  const says = (path: string, body: object): any => { const text = JSON.stringify({ run: "r", missed: 0, open: [], ...body }); return gates.answer("a", path, text, { waits: true }, () => station.tell("a", path, text)); };
  return {
    gates, station,
    claim: (nonce: string, more: object = {}): any => {
      const said = says(claimPath, { epoch: epoch.current, last: 0, nonce, name: "chat", input: "h", ...more });
      epoch.current ??= said.granted.epoch;
      return said;
    },
    settle: (seq: number): string => says(settlePath, { epoch: epoch.current, seq, current: epoch.current, last: seq, nonce: `s${seq}`, outcome: "ok", response: `msg-${seq}` }).settled,
    key: (seq: number): string => `${epoch.current}#${seq}`,
    close: (id: string) => gates.close("r", JSON.stringify({ machine: "a", id, for: 60_000 })),
  };
}

test("when a claim gets another number, its gate has not held, and its machine gets no other one in the run", () => {
  const { gates, station, claim, settle, close } = real();
  settle(claim("n1").granted.seq);
  assert.equal(claim("n2").granted.seq, 2);
  assert.deepEqual(close("g"), [200, { gate: "g", open: 1 }]);
  assert.deepEqual(gates.look("r", "g"), [200, { gate: "g", open: 1, held: true }]);
  assert.equal(claim("n2", { taken: 2 }).granted.seq, 3, "the repeat passes the closed gate");
  assert.equal(station.report("r").count, 2, "control: the ledger has one call for it");
  assert.equal((gates.look("r", "g")[1] as { held: boolean }).held, false);
  assert.equal(settle(3), "recorded");
  assert.deepEqual(gates.open("r", "g"), [200, { gate: "g", held: false }]);
  assert.equal(claim("n3").granted.seq, 4, "calls go on");
  settle(4);
  const [status, said] = close("g2");
  assert.equal(status, 409);
  assert.match((said as { error: string }).error, /^a had one number for two calls of the run r .*nobody can say here which of its calls are open/);
});

test("nor has it when a claim gets another number twice, and a call that the machine named was never said to be over", () => {
  const { gates, claim, settle, key, close } = real();
  claim("n1");
  close("g");
  assert.deepEqual(claim("n2", { open: [key(2)] }), { wait: 100 });
  assert.equal(claim("n1", { taken: 1 }).granted.seq, 2);
  assert.equal(claim("n1", { taken: 2 }).granted.seq, 3);
  assert.equal(settle(3), "recorded");
  assert.equal((gates.look("r", "g")[1] as { held: boolean }).held, false);
  assert.deepEqual(gates.open("r", "g"), [200, { gate: "g", held: false }]);
  assert.equal(close("g2")[0], 409);
});

test("a claim that got another number before any gate was asked for leaves its machine without one, and no other machine", () => {
  const { gates, claim, close, station } = real();
  claim("n1");
  claim("n1", { taken: 1 });
  assert.equal(close("g")[0], 409);
  const text = JSON.stringify({ run: "r", missed: 0, open: [], epoch: null, last: 0, nonce: "m1", name: "chat", input: "h" });
  gates.answer("b", claimPath, text, { waits: true }, () => station.tell("b", claimPath, text));
  assert.deepEqual(gates.close("r", JSON.stringify({ machine: "b", id: "g", for: 60_000 })), [200, { gate: "g", open: 1 }]);
});

test("a copy that only said what came of its source's call before a restart gets no gate, for the ledger's report is the one of a copy that claimed", () => {
  const ran = [false, true].map((claims) => {
    const station = new Station(":memory:", { worker: "w" }), tell = (machine: string, path: string, body: object): any => station.tell(machine, path, JSON.stringify({ run: "r", missed: 0, open: [], last: 0, ...body }));
    const { epoch } = tell("a", claimPath, { epoch: null, nonce: "n1", name: "chat", input: "h" }).granted;
    if (claims) assert.ok(tell("b", claimPath, { epoch, last: 1, nonce: "n2", name: "chat", input: "h", open: [`${epoch}#1`] }).forked);
    assert.equal(tell("b", settlePath, { epoch, seq: 1, current: epoch, last: 1, nonce: "s1", outcome: "ok", response: "msg-b" }).settled, "separate");
    return station;
  });
  assert.deepEqual(ran[0]!.report("r"), ran[1]!.report("r"));
  for (const station of ran) {
    const [status, said] = new Gates({ report: (run) => station.report(run) }).close("r", JSON.stringify({ machine: "b", id: "g", for: 60_000 }));
    assert.equal(status, 409);
    assert.match((said as { error: string }).error, /^not all calls of b .*started again/);
  }
});

/** What comes of one call when its claims are answered so, one after the other, and the last answer for all that follow. */
async function called(answers: { status?: number; body: object }[], waits = true): Promise<{ key: boolean; claims: number[]; paused: number[]; problems: number }> {
  const claims: number[] = [], paused: number[] = [], problems: unknown[] = [];
  let drawn = 0, key = true;
  const client = new Forkex({ url: "", run: "r", waits, onProblem: (error) => problems.push(error) }, {
    send: async (path, body) => {
      if (path !== claimPath) return { status: 200, text: '{"settled":"recorded"}' };
      claims.push(JSON.parse(body).attempt);
      const { status = 200, body: said } = answers[Math.min(claims.length, answers.length) - 1]!;
      return { status, text: JSON.stringify(said) };
    },
    random: () => `random-value-${++drawn}`,
    wait: async (ms) => void paused.push(ms),
  });
  await client.operation("chat", async (operation) => { key = operation.key !== undefined; });
  return { key, claims, paused, problems: problems.length };
}
const granted = { body: { granted: { epoch: "e", seq: 1 } } };

test("a time to wait that is not from 50 to 500 ms, or stands beside something else, is no answer", async () => {
  const lost = await called([{ body: {} }, granted]);
  assert.deepEqual(lost, { key: true, claims: [1, 2], paused: [50], problems: 0 }, "control");
  for (const body of [{ wait: 49 }, { wait: 501 }, { wait: 0 }, { wait: -1 }, { wait: 100.5 }, { wait: "100" }, { wait: null }, { wait: true }, { wait: 100, error: "no" }, { wait: 100, granted: { epoch: "", seq: 1 } }, { wait: 100, forked: {} }]) {
    assert.deepEqual(await called([{ body }, granted]), lost, JSON.stringify(body));
  }
  for (const wait of [50, 500]) assert.deepEqual(await called([{ body: { wait } }, granted]), { key: true, claims: [1, 1], paused: [wait], problems: 0 });
});

test("a client that did not say that it waits takes no such answer", async () => {
  assert.deepEqual(await called([{ body: { wait: 100 } }, granted], false), { key: true, claims: [1, 2], paused: [50], problems: 0 });
});

for (const status of [400, 403, 413]) test(`a claim that is refused with a ${status} while it waits is not sent again, and its call runs without one`, async () => {
  const refused = { status, body: { error: "no" } };
  assert.deepEqual(await called([refused]), { key: false, claims: [1], paused: [], problems: 1 }, "control");
  assert.deepEqual(await called([{ body: { wait: 50 } }, { body: { wait: 60 } }, refused]), { key: false, claims: [1, 1, 1], paused: [50, 60], problems: 1 });
});
