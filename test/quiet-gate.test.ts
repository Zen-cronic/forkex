// What a gate remembers and for how long, by a clock that the test sets, and answers to a waiting claim that do not fit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Forkex } from "../src/client/index.ts";
import type { Operation, Report } from "../src/core/ledger.ts";
import { Gates } from "../src/service/gate.ts";

const claimPath = "/forkex/claim", settlePath = "/forkex/settle";
/** Gates, and a machine whose claims are granted with the numbers from 1. */
function setting() {
  let time = 0, seq = 0;
  const operations = new Map<string, Operation>();
  const gates = new Gates({ now: () => time, report: (run) => ({ run, operations: [...operations.values()], problems: [] }) as unknown as Report });
  const body = (nonce: string, open: string[] = []): string => JSON.stringify({ run: "r", epoch: "e", last: seq, nonce, name: "chat", input: "h", missed: 0, open });
  return {
    gates, body, pass: (ms: number): void => { time += ms; },
    granted: (machine: string, nonce: string, { waits = true, open = [], as }: { waits?: boolean; open?: string[]; as?: number } = {}): number => {
      const its = as ?? ++seq;
      if (as === undefined) operations.set(`${its}`, { epoch: "e", seq: its, machine, name: "chat", outcome: null, response: null, from: null });
      gates.heard(machine, claimPath, body(nonce, open), waits, { granted: { epoch: "e", seq: its } });
      return its;
    },
    settled: (machine: string, its: number): void => {
      operations.get(`${its}`)!.outcome = "ok";
      gates.heard(machine, settlePath, JSON.stringify({ run: "r", epoch: "e", seq: its }), false, { settled: "recorded" });
    },
    close: (machine: string, id: string, ms = 60_000) => gates.close("r", JSON.stringify({ machine, id, for: ms })),
  };
}

for (const how of ["opened", "left to run out"]) test(`a gate that was ${how} says for 60 s how it ended, and is then unknown`, () => {
  const { gates, pass, granted, settled, close } = setting(), held = how === "opened";
  settled("a", granted("a", "n1"));
  assert.deepEqual(close("a", "g", 5_000), [200, { gate: "g", open: 0 }]);
  if (held) assert.deepEqual(gates.open("r", "g"), [200, { gate: "g", held }]);
  else pass(5_000);
  pass(59_999);
  assert.deepEqual(gates.look("r", "g"), [200, { gate: "g", open: 0, held }]);
  assert.deepEqual(gates.open("r", "g"), [200, { gate: "g", held }]);
  assert.equal(close("a", "g")[0], 409, "its id is not taken for a closed gate");
  pass(1);
  assert.equal(gates.look("r", "g")[0], 404);
  assert.equal(gates.open("r", "g")[0], 404);
  assert.equal(close("a", "g")[0], 200);
});

test("the same id for another machine closes nothing", () => {
  const { gates, body, granted, close } = setting();
  granted("a", "n1");
  granted("b", "n2");
  assert.equal(close("a", "g")[0], 200);
  assert.equal(close("b", "g")[0], 409);
  assert.equal(gates.holds("b", claimPath, body("n3"), true), undefined);
});

test("a call settled out of order, or named again later, is counted right", () => {
  const { gates, granted, settled, close } = setting(), its = Array.from({ length: 9 }, (_, nth) => granted("a", `n${nth}`)), open = (): unknown => (gates.look("r", "g")[1] as { open: number }).open;
  close("a", "g", 600_000);
  for (const [nth, seq] of [5, 3, 4, 9, 1, 7, 8, 2, 6].entries()) {
    settled("a", seq);
    settled("a", seq);
    assert.equal(open(), 8 - nth);
  }
  gates.heard("a", "/forkex/present", JSON.stringify({ run: "r", open: its.map((seq) => `e#${seq}`) }), false, { epoch: "e" });
  assert.equal(open(), 0);
  // An answer that was given before, to a claim that came twice.
  granted("a", "n3", { as: 4 });
  assert.deepEqual(gates.look("r", "g"), [200, { gate: "g", open: 0, held: true }]);
});

test("of very many machines the ones heard last are known, and one with a closed gate stays known", () => {
  const { gates, body, granted, close } = setting();
  granted("first", "n1");
  granted("second", "n2");
  assert.equal(close("first", "g")[0], 200);
  for (let nth = 0; nth < 10_000; nth++) granted(`m${nth}`, "n");
  assert.deepEqual(gates.holds("first", claimPath, body("n3"), true), { wait: 100 });
  const [status, said] = close("second", "g2");
  assert.equal(status, 409);
  assert.match((said as { error: string }).error, /since this service started/);
  assert.equal(close("m9999", "g3")[0], 200);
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
