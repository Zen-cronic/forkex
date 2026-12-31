// D19 to D21, D25, E1 and E4: what the client believes of the ledger's answers, and how long a close goes on asking.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Forkex, type Operation } from "../src/client/index.ts";
import { Ledger, type PresentRequest, type SettleAnswer, type SettleRequest } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";
import { neverCopied } from "./memory-of.ts";
import { operationOf } from "./process.ts";

type Answer = { status: number; text: string };
const ok = (body: unknown): Answer => ({ status: 200, text: JSON.stringify(body) });
const nextTurn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A client whose ledger answers as told. Pauses between attempts are short, and no time limit ever runs out. */
function client(answer: (path: string, nth: number) => Answer) {
  const sent: { path: string; body: string }[] = [];
  const problems: unknown[] = [];
  let drawn = 0;
  const forkex = new Forkex({ url: "", run: "r", onProblem: (error) => problems.push(error) }, {
    send: async (path, body) => {
      sent.push({ path, body });
      return answer(path, sent.filter((one) => one.path === path).length);
    },
    random: () => `random-value-${++drawn}`,
    wait: (_, idle) => (idle ? new Promise(() => {}) : nextTurn()),
  });
  const bodies = <Body>(path: string): Body[] => sent.filter((one) => one.path === path).map(({ body }) => JSON.parse(body) as Body);
  return { forkex, sent, problems, bodies };
}
const granted = ok({ granted: { epoch: "e", seq: 1 } });
const recorded = ok({ settled: "recorded" });
const presented = ok({ epoch: "e" });

// D19

for (const [what, answer] of [
  ["an empty object", ok({})], ["null", ok(null)], ["a list", ok([])], ["text", ok("granted")], ["nothing", { status: 200, text: "" }], ["a web page", { status: 200, text: "<html></html>" }],
  ["an empty grant", ok({ granted: {} })], ["a null grant", ok({ granted: null })], ["a grant without an epoch", ok({ granted: { seq: 1 } })], ["a grant without a seq", ok({ granted: { epoch: "e" } })],
  ["an empty epoch", ok({ granted: { epoch: "", seq: 1 } })], ["an epoch that is a number", ok({ granted: { epoch: 7, seq: 1 } })],
  ["a seq of 0", ok({ granted: { epoch: "e", seq: 0 } })], ["a negative seq", ok({ granted: { epoch: "e", seq: -1 } })], ["a broken seq", ok({ granted: { epoch: "e", seq: 1.5 } })],
  ["a seq that is text", ok({ granted: { epoch: "e", seq: "1" } })], ["a null seq", ok({ granted: { epoch: "e", seq: null } })],
  ["an empty fork", ok({ forked: {} })], ["a null fork", ok({ forked: null })], ["a fork with an empty epoch", ok({ forked: { epoch: "" } })], ["a fork whose epoch is a number", ok({ forked: { epoch: 7 } })],
  ["the answer to a settlement", recorded],
] as const) {
  test(`D19: a claim answered with ${what} is refused: the work runs once, without a key, and is missed`, async () => {
    const { forkex, problems, bodies } = client((path) => (path.endsWith("/claim") ? answer : path.endsWith("/settle") ? recorded : presented));
    const operations: Operation[] = [];
    assert.equal(await forkex.operation("chat", async (operation) => { operations.push(operation); return "answer"; }, { responseId: (id) => id }), "answer");
    assert.deepEqual(operations.map(({ key }) => key), [undefined]);
    assert.ok(problems.length >= 1, "the problem handler hears of it");
    await forkex.close();
    assert.deepEqual(bodies("/forkex/settle"), [], "there is nothing to settle");
    assert.deepEqual(bodies<PresentRequest>("/forkex/present").map(({ epoch, missed, open }) => ({ epoch, missed, open })), [{ epoch: null, missed: 1, open: [] }]);
  });
}

test("D19: a grant is taken, and a fork needs no more than its epoch", async () => {
  const { forkex, bodies } = client((path, nth) => (path.endsWith("/claim") ? (nth === 1 ? ok({ forked: { epoch: "own" } }) : ok({ granted: { epoch: "own", seq: 1 } })) : path.endsWith("/settle") ? recorded : presented));
  let key: string | undefined;
  await forkex.operation("chat", async (operation) => { key = operation.key; return "answer"; });
  assert.equal(operationOf(key!), "own#1");
  assert.deepEqual(bodies<{ epoch: string | null }>("/forkex/claim").map(({ epoch }) => epoch), [null, "own"]);
});

// D20

/** One operation whose settlement is answered with `first`, and with `atClose` from the close on. */
const settledAs = async (first: Answer, atClose: Answer) => {
  let closing = false;
  const { forkex, problems, bodies } = client((path) => (path.endsWith("/claim") ? granted : path.endsWith("/settle") ? (closing ? atClose : first) : presented));
  assert.equal(await forkex.operation("chat", async () => "answer", { responseId: (id) => id }), "answer");
  for (let n = 0; n < 20; n++) await nextTurn();
  const before = bodies<SettleRequest>("/forkex/settle");
  closing = true;
  await forkex.close();
  return { before, problems, after: bodies<SettleRequest>("/forkex/settle").slice(before.length), told: bodies<PresentRequest>("/forkex/present").map(({ open }) => open) };
};

for (const settled of ["recorded", "copy", "separate", "unresolved", "conflict"] satisfies SettleAnswer["settled"][]) {
  test(`D20: a settlement answered "${settled}" is done with`, async () => {
    const { before, after, told } = await settledAs(ok({ settled }), recorded);
    assert.deepEqual([before.length, after.length, told], [1, 0, [[]]]);
  });
}

for (const [what, answer] of [
  ["an empty object", ok({})], ["null", ok(null)], ["a list", ok([])], ["nothing", { status: 200, text: "" }], ["a web page", { status: 200, text: "<html></html>" }],
  ["a word the ledger does not use", ok({ settled: "maybe" })], ["no word", ok({ settled: true })], ["the answer to a claim", granted], ["an error under status 200", ok({ error: "busy" })],
] as const) {
  test(`D20: a settlement answered with ${what} is sent again at the close`, async () => {
    const { before, after, told } = await settledAs(answer, recorded);
    assert.ok(before.length >= 1 && after.length >= 1, `sent ${before.length} times before the close, ${after.length} at it`);
    assert.equal(new Set([...before, ...after].map(({ nonce, epoch, seq, response }) => JSON.stringify([nonce, epoch, seq, response]))).size, 1, "it is the same settlement each time");
    assert.deepEqual(told, [[]], "once it is through, it is not told as open");
  });

  test(`D20: a settlement always answered with ${what} is told as open`, async () => {
    const { after, told } = await settledAs(answer, answer);
    assert.ok(after.length >= 1, "it is sent again at the close");
    assert.deepEqual(told, [["e#1"]]);
  });
}

// D21

test("D21: a close starts no request once its time is up, though every request ends at once", async (context) => {
  // The clock is played: only a request moves it, by 1 ms, so a busy computer changes nothing.
  const within = 100, operations = 2_500, started: { path: string; at: number }[] = [];
  let now = 0, closing = false, turned = false, seq = 0, drawn = 0;
  const today = Date.now();
  context.mock.method(performance, "now", () => now);
  context.mock.method(Date, "now", () => today + now);
  const forkex = new Forkex({ url: "", run: "r" }, {
    send: async (path) => {
      if (closing) {
        assert.ok(!turned, "control: no timer could fire since the close began");
        started.push({ path, at: now++ });
      }
      return path.endsWith("/claim") ? ok({ granted: { epoch: "e", seq: ++seq } }) : path.endsWith("/settle") ? { status: 500, text: JSON.stringify({ error: "failed" }) } : presented;
    },
    random: () => `random-value-${++drawn}`,
    wait: (ms, idle) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (idle) timer.unref();
    }),
  });
  await Promise.all(Array.from({ length: operations }, () => forkex.operation("chat", async () => "answer")));
  assert.equal(seq, operations, "control: every operation was claimed");

  closing = true;
  setImmediate(() => { turned = true; });
  await forkex.close({ within });
  const asked = started.length;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(asked >= 1, "control: the close did ask");
  assert.ok(asked <= within, `${asked} requests of 1 ms were started in ${within} ms`);
  assert.equal(started.length, asked, "none is started after the close");
  assert.equal(started.filter(({ path }) => path.endsWith("/present")).length, 0, "no present is sent");
});

// D25

/** A client and a real ledger under a played clock: a wait ends when the clock gets there, and no real time passes. */
function played() {
  const ledger = new Ledger(":memory:");
  ledger.expect("r", [{ machine: "a", from: null }]);
  const waits: { until: number; end: () => void }[] = [];
  const pauses: number[] = [];
  const problems: unknown[] = [];
  let drawn = 0;
  const stage = {
    ledger, pauses, problems, now: 0,
    /** The machine the client runs in. A capture that is played changes it: the client goes on as the fork. */
    machine: "a",
    sent: [] as { path: string; at: number }[],
    /** Answers in the ledger's place. A rejection is a request that got no answer. */
    instead: (_path: string): Promise<Answer> | undefined => undefined,
    forkex: undefined as unknown as Forkex,
    /** Plays until `work` ends, or for `ms`, and gives the time that passed. */
    async play(work?: Promise<unknown>, ms = Infinity): Promise<number> {
      const from = stage.now;
      let ended = false;
      void work?.finally(() => { ended = true; });
      for (let step = 0; step < 5_000; step++) {
        for (let n = 0; n < 5; n++) await nextTurn();
        if (ended) return stage.now - from;
        waits.sort((one, other) => one.until - other.until);
        if (!waits[0] || waits[0].until > from + ms) {
          assert.notEqual(ms, Infinity, "it waits for nothing, and does not end");
          stage.now = from + ms;
          return ms;
        }
        const { until, end } = waits.shift()!;
        stage.now = Math.max(stage.now, until);
        end();
      }
      throw new Error("it goes on and on");
    },
  };
  stage.forkex = new Forkex({ url: "", run: "r", onProblem: (error) => problems.push(error) }, {
    send: (path, body) => {
      stage.sent.push({ path, at: stage.now });
      return stage.instead(path) ?? Promise.resolve().then(() => ok(tell(ledger, stage.machine, path, body)));
    },
    random: () => `random-value-${++drawn}`,
    wait: (ms, idle) => {
      if (!idle) pauses.push(ms);
      return new Promise((end) => waits.push({ until: stage.now + ms, end }));
    },
  });
  return stage;
}
const lost = (): Promise<Answer> => Promise.reject(new Error("no answer"));
const times = ({ sent }: { sent: { path: string }[] }, route: string): number => sent.filter(({ path }) => path.endsWith(`/${route}`)).length;
const call = ({ forkex }: { forkex: Forkex }): Promise<string> => forkex.operation("chat", async () => "msg-1", { responseId: (id) => id });

test("D25: a ledger that comes back 20 seconds into a close still gets the settlement and the present", async () => {
  const stage = played();
  stage.instead = (path) => (path.endsWith("/claim") ? undefined : lost());
  await stage.play(call(stage));
  const from = stage.now;
  stage.instead = () => (stage.now < from + 20_000 ? lost() : undefined);
  const took = await stage.play(stage.forkex.close({ within: 30_000 }));
  assert.ok(took >= 20_000 && took <= 21_000, `the close took ${took} ms`);
  const { verdict, count } = stage.ledger.report("r");
  assert.deepEqual([verdict, count], ["VERIFIED", 1]);
});

test("D25: the waits of a close grow to at most 1,000 ms, and it ends when its time is over", async () => {
  const stage = played();
  await stage.play(call(stage));
  stage.instead = lost;
  stage.pauses.length = stage.sent.length = 0;
  assert.equal(await stage.play(stage.forkex.close({ within: 30_000 })), 30_000);
  const { pauses } = stage;
  assert.ok(Math.max(...pauses) <= 1_000, `the longest wait is ${Math.max(...pauses)} ms`);
  assert.deepEqual(pauses, [...pauses].sort((one, other) => one - other), "no wait is shorter than the one before");
  assert.ok(pauses[0]! < pauses.at(-1)!, "they grow");
  assert.ok(times(stage, "present") >= 30 && times(stage, "present") <= 60, `asked ${times(stage, "present")} times in 30 s`);
  assert.ok(stage.problems.length >= 1, "it is reported");

  const asked = stage.sent.length;
  stage.instead = () => undefined;
  await stage.play(undefined, 10_000);
  assert.equal(stage.sent.length, asked, "nothing is sent once the time is over");
  assert.equal(stage.ledger.report("r").verdict, "UNVERIFIED");
});

// A 5xx is another matter: client-faults.test.ts, N2.
for (const status of [400]) {
  test(`D25: during a close, an answer of ${status} is not asked for again`, async () => {
    const stage = played();
    stage.instead = (path) => (path.endsWith("/claim") ? undefined : lost());
    await stage.play(call(stage));
    stage.instead = () => Promise.resolve({ status, text: JSON.stringify({ error: "refused" }) });
    stage.sent.length = 0;
    await stage.play(stage.forkex.close({ within: 30_000 }));
    assert.deepEqual([times(stage, "settle"), times(stage, "present")], [1, 1]);
  });
}

test("D25: outside a close, a claim and a settlement have three attempts", async () => {
  const unclaimed = played();
  unclaimed.instead = lost;
  await unclaimed.play(call(unclaimed));
  await unclaimed.play(undefined, 60_000);
  assert.deepEqual([times(unclaimed, "claim"), times(unclaimed, "settle")], [3, 0]);
  const unsettled = played();
  unsettled.instead = (path) => (path.endsWith("/settle") ? lost() : undefined);
  await unsettled.play(call(unsettled));
  await unsettled.play(undefined, 60_000);
  assert.deepEqual([times(unsettled, "claim"), times(unsettled, "settle")], [1, 3]);
});

test("D25: a close with nothing in the way takes no time", async () => {
  const stage = played();
  await stage.play(call(stage));
  stage.pauses.length = 0;
  assert.equal(await stage.play(stage.forkex.close({ within: 30_000 })), 0);
  assert.deepEqual([stage.pauses, stage.ledger.report("r").verdict], [[], "VERIFIED"]);
});

// E1

const both = { settled: "recorded", error: "could not commit" };

for (const [what, body] of [
  ...["recorded", "copy", "separate", "unresolved", "conflict"].map((settled) => [`"${settled}" and an error`, { settled, error: "could not commit" }] as const),
  ["a known word and an empty error", { settled: "recorded", error: "" }], ["a known word and an error that is false", { settled: "recorded", error: false }],
  ["a known word and an error that is an object", { settled: "recorded", error: { code: 5 } }],
] as const) {
  test(`E1: a settlement answered with ${what} is kept, reported and sent again at the close`, async () => {
    const { before, after, told, problems } = await settledAs(ok(body), recorded);
    assert.ok(before.length >= 1 && after.length >= 1, `sent ${before.length} times before the close, ${after.length} at it`);
    assert.equal(new Set([...before, ...after].map(({ nonce, epoch, seq, response }) => JSON.stringify([nonce, epoch, seq, response]))).size, 1, "it is the same settlement each time");
    assert.ok(problems.length >= 1, "the problem handler hears of it");
    assert.deepEqual(told, [[]], "once it is through, it is not told as open");
  });
}

test("E1: a settlement always answered with a known word and an error is told as open", async () => {
  const { told } = await settledAs(ok(both), ok(both));
  assert.deepEqual(told, [["e#1"]]);
});

test("E1: a null error beside a known word is no error", async () => {
  const { before, after, told, problems } = await settledAs(ok({ settled: "recorded", error: null }), recorded);
  assert.deepEqual([before.length, after.length, told, problems.length], [1, 0, [[]], 0]);
});

for (const [when, mended] of [["until the close", true], ["for good", false]] as const) {
  test(`E1: a fork whose settlement never reached the ledger is not lost behind a VERIFIED run, with the error there ${when}`, async () => {
    const stage = played();
    const { ledger, forkex } = stage;
    let key: string | undefined;
    const work = forkex.operation("chat", async (operation) => {
      key = operation.key;
      // The capture is here, with the call in flight. From now on this client is the fork's.
      stage.machine = "b";
      stage.instead = (path) => (path.endsWith("/settle") ? Promise.resolve(ok(both)) : undefined);
      return "msg-of-the-fork";
    }, { responseId: (id) => id });
    assert.equal(await stage.play(work).then(() => work), "msg-of-the-fork");
    ledger.expect("r", [{ machine: "b", from: "a", at: Date.now() }]);

    // The source gets an answer of its own, settles it and closes.
    const [epoch, seq] = [operationOf(key!).slice(0, operationOf(key!).lastIndexOf("#")), Number(operationOf(key!).slice(operationOf(key!).lastIndexOf("#") + 1))];
    ledger.settle("a", { run: "r", epoch, seq, current: epoch, last: seq, nonce: "the-source-settles", outcome: "ok", response: "msg-of-the-source" });
    ledger.present("a", { run: "r", epoch, last: seq, nonce: "the-source-closes", ...neverCopied, missed: 0, open: [] });

    if (mended) stage.instead = () => undefined;
    await stage.play(forkex.close({ within: 30_000 }));
    const { verdict, count, operations } = ledger.report("r");
    if (mended) {
      assert.deepEqual([verdict, count], ["VERIFIED", 2], "the provider was called twice");
      assert.deepEqual(operations.map(({ response }) => response).sort(), ["msg-of-the-fork", "msg-of-the-source"]);
    } else assert.equal(verdict, "UNVERIFIED", `it says ${count} for two calls`);
    assert.ok(stage.problems.length >= 1, "the problem handler hears of it");
  });
}

// E4

/** Has the client make one more call as soon as it pauses, and gives that call. */
const inThePause = (stage: ReturnType<typeof played>, response: string): { made?: Promise<string> } => {
  const late: { made?: Promise<string> } = {};
  void nextTurn().then(() => { late.made = stage.forkex.operation("chat", async () => response, { responseId: (id) => id }); });
  return late;
};
/** A close during which one operation starts and ends, wholly in the pause after the fifth present that got no answer. */
const closeWithLateCall = async (afterwards: () => Promise<Answer> | undefined) => {
  const stage = played();
  await stage.play(call(stage));
  stage.sent.length = 0;
  let late: { made?: Promise<string> } = {};
  let presentsThen = 0;
  stage.instead = (path) => {
    if (path.endsWith("/present")) {
      if (times(stage, "present") > 5) return undefined;
      if (times(stage, "present") === 5) late = inThePause(stage, "msg-late");
      return lost();
    }
    if (!path.endsWith("/settle")) return undefined;
    if (times(stage, "settle") > 3) return afterwards();
    presentsThen = times(stage, "present");
    return lost();
  };
  const took = await stage.play(stage.forkex.close({ within: 30_000 }));
  assert.equal(await late.made, "msg-late", "control: the late call was made");
  assert.equal(times(stage, "claim"), 1, "control: it was claimed");
  assert.equal(presentsThen, 5, "control: its three attempts were over within the pause");
  return { stage, took };
};

test("E4: a close sends again the settlement of an operation that started and ended in one of its pauses", async () => {
  const { stage, took } = await closeWithLateCall(() => undefined);
  const { verdict, count, operations } = stage.ledger.report("r");
  assert.deepEqual(operations.map(({ outcome, response }) => [outcome, response]), [["ok", "msg-1"], ["ok", "msg-late"]], "the ledger has the settlement when the close is over");
  assert.deepEqual([verdict, count], ["VERIFIED", 2]);
  assert.ok(took <= 30_000, `the close took ${took} ms`);
});

test("E4: when the late settlement never gets an answer, the close still ends at its limit", async () => {
  const { stage, took } = await closeWithLateCall(lost);
  assert.ok(times(stage, "settle") > 3, "it is sent again");
  assert.ok(took <= 30_000, `the close took ${took} ms`);
  assert.equal(stage.ledger.report("r").verdict, "UNVERIFIED");
});

test("E4: a late settlement that is refused is not sent again without end", async () => {
  const { stage, took } = await closeWithLateCall(() => Promise.resolve({ status: 400, text: JSON.stringify({ error: "refused" }) }));
  const refused = times(stage, "settle") - 3;
  assert.ok(refused >= 1 && refused <= 3, `it was refused ${refused} times`);
  assert.ok(took < 5_000, `the close took ${took} ms`);
  assert.equal(stage.ledger.report("r").verdict, "UNVERIFIED");
});

test("E4 (derived): the same holds for a pause in which the close waits to send another settlement again", async () => {
  const stage = played();
  stage.instead = (path) => (path.endsWith("/settle") ? lost() : undefined);
  await stage.play(call(stage));
  await stage.play(undefined, 60_000);
  stage.sent.length = 0;
  let late: { made?: Promise<string> } = {};
  stage.instead = (path) => {
    if (!path.endsWith("/settle") || times(stage, "settle") > 8) return undefined;
    if (times(stage, "settle") === 5) late = inThePause(stage, "msg-late");
    return lost();
  };
  await stage.play(stage.forkex.close({ within: 30_000 }));
  assert.equal(await late.made, "msg-late", "control: the late call was made");
  const { verdict, count, operations } = stage.ledger.report("r");
  assert.deepEqual(operations.map(({ outcome, response }) => [outcome, response]), [["ok", "msg-1"], ["ok", "msg-late"]]);
  assert.deepEqual([verdict, count], ["VERIFIED", 2]);
});
