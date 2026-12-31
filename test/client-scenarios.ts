// What the client does when everything around it misbehaves. client.test.ts runs each of these in a process of its own,
// so one that never yields is killed and reported instead of holding up the rest.
import assert from "node:assert/strict";
import { Forkex, type Outside } from "../src/client/index.ts";
import { Ledger, type Report } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";

type Answer = { status: number; text: string };
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const never = <T>(): Promise<T> => new Promise<T>(() => {});
const soon = async <T>(what: string, work: Promise<T>): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not end`)), 8_000); });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
};
const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => unhandled.push(reason));

/** A client, a real ledger, and between them an outside whose every part can be broken and mended. */
class Stage {
  readonly ledger = new Ledger(":memory:");
  readonly sent: { path: string; body: string }[] = [];
  readonly problems: unknown[] = [];
  readonly keys: (string | undefined)[] = [];
  readonly forkex: Forkex;
  machine = "a";
  #drawn = 0;
  readonly pass = async (path: string, body: string): Promise<Answer> => {
    try {
      return { status: 200, text: JSON.stringify(tell(this.ledger, this.machine, path, body)) };
    } catch (error) {
      return { status: 400, text: JSON.stringify({ error: String(error) }) };
    }
  };
  readonly draw = (): string => `random-value-${++this.#drawn}`;
  readonly brief = (_: number, idle?: boolean): Promise<void> => (idle ? never() : tick());
  send: Outside["send"] = this.pass;
  random: Outside["random"] = this.draw;
  wait: Outside["wait"] = this.brief;

  constructor(onProblem?: (error: unknown) => unknown) {
    this.forkex = new Forkex({ url: "", run: "r", onProblem: (error) => { this.problems.push(error); return onProblem?.(error) as void; } }, {
      send: (path, body) => { this.sent.push({ path, body }); return this.send(path, body); },
      random: (bytes) => this.random(bytes),
      wait: (ms, idle) => this.wait(ms, idle),
    });
    this.ledger.expect("r", [{ machine: "a", from: null }]);
  }
  mend(): void {
    [this.send, this.random, this.wait] = [this.pass, this.draw, this.brief];
  }
  /** One wrapped call that must give back exactly what the work gave. */
  async call(during: () => void = () => {}): Promise<void> {
    const result = { id: `answer-${this.keys.length}` };
    const got = await soon("the operation", this.forkex.operation("chat", async ({ key }) => {
      this.keys.push(key);
      during();
      return result;
    }, { responseId: ({ id }) => id }));
    assert.equal(got, result, "the caller gets the work's own result");
  }
  /** The same for work that fails. */
  async fail(error: unknown, during: () => void = () => {}): Promise<void> {
    const outcome = await soon("the operation", this.forkex.operation("chat", async ({ key }) => {
      this.keys.push(key);
      during();
      throw error;
    }).then(() => ({ returned: true }), (thrown: unknown) => ({ thrown })));
    assert.ok("thrown" in outcome, "the work's failure reaches the caller");
    assert.equal(outcome.thrown, error, "the caller gets the work's own error");
  }
  close(): Promise<void> {
    return soon("the close", this.forkex.close());
  }
  /** Work that ran without a key can never be vouched for, and what is vouched for is counted right. */
  honest(when: string): Report {
    const report = this.ledger.report("r");
    if (this.keys.includes(undefined)) assert.equal(report.verdict, "UNVERIFIED", `${when}: work was missed`);
    if (report.verdict === "VERIFIED") assert.equal(report.count, this.keys.length, `${when}: VERIFIED with a wrong count`);
    return report;
  }
  paths(end: string): { path: string; body: string }[] {
    return this.sent.filter(({ path }) => path.endsWith(end));
  }
}
const boom = (): never => { throw new Error("broken outside"); };
const lost = (): Promise<never> => Promise.reject(new Error("lost"));

/** Real time, for the cases about a close's own limit. */
function timedStage(): Stage {
  const stage = new Stage();
  stage.wait = sleep;
  return stage;
}
async function closesInTime(stage: Stage): Promise<void> {
  let late = false;
  // Timers fire in the order of their times, however long the process was held up.
  const timer = setTimeout(() => { late = true; }, 450);
  await soon("the close", stage.forkex.close({ within: 300 }));
  clearTimeout(timer);
  assert.ok(!late, "a close within 300 ms was still going on after 450 ms");
}
/** Holds back every answer until let go. */
function hold(stage: Stage, which: string): () => void {
  const held: (() => void)[] = [];
  let open = false;
  stage.send = async (path, body) => {
    if (!open && path.endsWith(which)) await new Promise<void>((resolve) => held.push(resolve));
    return stage.pass(path, body);
  };
  return () => { open = true; for (const go of held.splice(0)) go(); };
}

const endless = (answer: (n: number) => Answer | Promise<Answer>) => async (): Promise<void> => {
  const stage = new Stage();
  let n = 0;
  stage.send = async () => answer(++n);
  let before = 0;
  await stage.call(() => { before = stage.sent.length; });
  assert.ok(before >= 1 && before <= 8, `${before} requests before the work ran`);
  assert.deepEqual(stage.keys, [undefined], "the work ran once, without a key");
  await stage.close();
  const present = stage.paths("present").at(-1);
  assert.ok(present, "the close is sent");
  assert.equal((JSON.parse(present.body) as { missed: number }).missed, 1);
};

const breaks: Record<string, (stage: Stage) => void> = {
  "random throws": (stage) => { stage.random = boom; },
  "send throws at once": (stage) => { stage.send = boom; },
  "send is lost": (stage) => { stage.send = lost; },
  "the ledger answers 500": (stage) => { stage.send = async () => ({ status: 500, text: "" }); },
  "the answer is not JSON": (stage) => { stage.send = async () => ({ status: 200, text: "<html>" }); },
  "send and wait both throw": (stage) => { stage.send = boom; stage.wait = boom; },
  "send is lost and wait rejects": (stage) => { stage.send = lost; stage.wait = lost; },
};

const handlers: Record<string, () => unknown> = {
  "throws": boom,
  "rejects": () => Promise.reject(new Error("careless handler")),
  "never settles": () => never(),
  "a then that throws": () => ({ then: boom }),
  "a then that cannot be read": () => Object.defineProperty({}, "then", { get: boom }),
  "a then that rejects": () => ({ then: (_: unknown, reject: (error: Error) => void) => reject(new Error("careless handler")) }),
  "a then that resolves to a rejection": () => ({ then: (resolve: (value: unknown) => void) => resolve(Promise.reject(new Error("careless handler"))) }),
  "a then that returns a rejection": () => ({ then: () => Promise.reject(new Error("careless handler")) }),
  "an object that throws at every touch": () => new Proxy({}, { get: boom, has: boom, getPrototypeOf: boom }),
};

export const scenarios: Record<string, () => Promise<void>> = {
  async "random throws"() {
    // Each draw in turn fails, once or from then on.
    const play = async (at: number, onwards: boolean): Promise<number> => {
      const stage = new Stage();
      let drawn = 0;
      stage.random = () => {
        const n = drawn++;
        return n === at || (onwards && n > at) ? boom() : stage.draw();
      };
      await stage.call();
      await stage.call();
      await stage.close();
      stage.mend();
      await stage.close();
      const report = stage.honest(`draw ${at} failed${onwards ? " and all after" : ""}`);
      if (at < 0) assert.deepEqual([report.verdict, report.count], ["VERIFIED", 2], "control: nothing failed");
      return drawn;
    };
    const draws = await play(-1, false);
    assert.ok(draws > 0);
    for (let at = 0; at < draws; at++) for (const onwards of [false, true]) await play(at, onwards);
  },
  async "random throws, work fails"() {
    const error = Object.freeze(new Error("the work's own"));
    for (let at = 0; at < 4; at++) {
      const stage = new Stage();
      let drawn = 0;
      stage.random = () => (drawn++ >= at ? boom() : stage.draw());
      await stage.fail(error);
      await stage.fail(undefined);
      stage.mend();
      await stage.close();
      assert.equal(stage.honest(`draws from ${at} failed`).verdict, "UNVERIFIED");
    }
  },
  async "send throws"() {
    for (const from of ["the claim", "the settlement"]) {
      const stage = new Stage();
      await stage.call();
      const break_ = (): void => { stage.send = boom; };
      if (from === "the claim") break_();
      await stage.call(break_);
      stage.mend();
      await stage.close();
      const report = stage.honest(`send threw from ${from}`);
      if (from === "the claim") assert.ok(report.problems.some(({ kind }) => kind === "missed"));
    }
  },
  async "send throws, work fails"() {
    const error = new Error("the work's own");
    const stage = new Stage();
    stage.send = boom;
    await stage.fail(error);
    stage.mend();
    await stage.fail(error, () => { stage.send = boom; });
    stage.mend();
    await stage.close();
    assert.equal(stage.honest("send threw").verdict, "UNVERIFIED");
  },
  async "wait throws"() {
    for (const wait of [boom, lost]) {
      const stage = new Stage();
      stage.send = lost;
      stage.wait = wait;
      await stage.call();
      await stage.fail(new Error("the work's own"));
      stage.mend();
      await stage.close();
      assert.equal(stage.honest("wait failed").verdict, "UNVERIFIED");
    }
  },

  ...Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [`handler: ${name}`, async () => {
    const stage = new Stage(handler);
    stage.send = lost;
    await stage.call();
    await stage.fail(new Error("the work's own"));
    await stage.close();
    assert.ok(stage.problems.length >= 2, "the handler was told");
    stage.mend();
    await stage.call();
    assert.notEqual(stage.keys.at(-1), undefined, "the client goes on");
    await stage.close();
  }])),

  "endless: a new fork each time": endless((n) => ({ status: 200, text: JSON.stringify({ forked: { epoch: `epoch-${n}`, parent: `epoch-${n - 1}`, at: 0 } }) })),
  "endless: the same fork again": endless(() => ({ status: 200, text: JSON.stringify({ forked: { epoch: "epoch", parent: "epoch", at: 0 } }) })),
  "endless: a fork or a loss in turn": endless((n) => (n % 3 === 0 ? { status: 200, text: JSON.stringify({ forked: { epoch: `epoch-${n}`, parent: "epoch", at: 0 } }) } : lost())),
  "endless: an answer that says nothing": endless(() => ({ status: 200, text: "{}" })),
  "endless: null": endless(() => ({ status: 200, text: "null" })),
  "endless: not JSON": endless(() => ({ status: 200, text: "<html>" })),
  "endless: refused": endless(() => ({ status: 400, text: '{"error":"no"}' })),
  async "a fork of a fork claims"() {
    const stage = new Stage();
    await stage.call();
    await stage.close();
    for (const [machine, from] of [["b", "a"], ["c", "b"]] as const) {
      stage.ledger.expect("r", [{ machine, from, at: Date.now() }]);
      stage.machine = machine;
      await stage.call();
      await stage.close();
    }
    assert.ok(!stage.keys.includes(undefined));
    const { verdict, count, epochs } = stage.ledger.report("r");
    assert.deepEqual([verdict, count, epochs.length], ["VERIFIED", 3, 3]);
  },

  ...Object.fromEntries(Object.entries(breaks).map(([name, break_]) => [`close: ${name}`, async () => {
    for (const during of [false, true]) {
      const stage = new Stage();
      await stage.call();
      break_(stage);
      const closing = [stage.close(), stage.close()];
      const working = during ? stage.call() : undefined;
      await Promise.all([...closing, working]);
      assert.ok(stage.problems.length > 0, "the failed close is reported");
      assert.notEqual(stage.ledger.report("r").verdict, "VERIFIED");
      stage.mend();
      await stage.call();
      assert.notEqual(stage.keys.at(-1), undefined, "later work is claimed");
      await stage.close();
      const report = stage.honest(name);
      assert.ok(report.epochs.every(({ closed }) => closed), "a later close gets through");
      if (!during) assert.deepEqual([report.verdict, report.count], ["VERIFIED", 2]);
    }
  }])),

  async "limit: a running operation"() {
    const stage = timedStage();
    let finish = (): void => {};
    const running = stage.forkex.operation("chat", () => new Promise<void>((resolve) => { finish = resolve; }));
    await closesInTime(stage);
    assert.ok(stage.problems.length > 0, "it is reported");
    finish();
    await soon("the operation", running);
    await sleep(20);
    assert.equal(stage.paths("present").length, 0, "nothing is sent once the time is up");
  },
  async "limit: a claim with no answer"() {
    const stage = timedStage();
    const letGo = hold(stage, "claim");
    const running = stage.call();
    await closesInTime(stage);
    letGo();
    await running;
    await sleep(20);
    assert.equal(stage.paths("present").length, 0, "nothing is sent once the time is up");
  },
  async "limit: a settlement sent again"() {
    for (const answer of ["held", "lost"]) {
      const stage = timedStage();
      stage.wait = stage.brief;
      await stage.call(() => { stage.send = lost; });
      const told = stage.problems.length;
      stage.wait = sleep;
      const letGo = answer === "held" ? hold(stage, "settle") : (): void => {};
      // Lost, it is the pause before the next attempt that lasts.
      if (answer === "lost") stage.wait = (ms, idle) => (idle ? sleep(ms) : sleep(Math.max(ms, 1_000)));
      await closesInTime(stage);
      assert.ok(stage.problems.length > told, "it is reported");
      letGo();
      await sleep(20);
      assert.equal(stage.paths("present").length, 0, "nothing is sent once the time is up");
    }
  },
  async "limit: the present itself"() {
    const stage = timedStage();
    await stage.call();
    const letGo = hold(stage, "present");
    await closesInTime(stage);
    assert.equal(stage.paths("present").length, 1);
    assert.ok(stage.problems.length > 0, "it is reported");
    const next = stage.call();
    await sleep(20);
    assert.equal(stage.paths("claim").length, 1, "new work waits for the present on its way");
    assert.equal(stage.keys.length, 1, "new work waits for the present on its way");
    letGo();
    await next;
    assert.equal(stage.paths("claim").length, 2);
    await stage.close();
    assert.deepEqual([stage.ledger.report("r").verdict, stage.ledger.report("r").count], ["VERIFIED", 2]);
  },
  async "limit: a second close behind a slow one"() {
    const stage = timedStage();
    await stage.call();
    const letGo = hold(stage, "present");
    const first = stage.forkex.close({ within: 300 });
    await tick();
    await closesInTime(stage);
    await soon("the first close", first);
    letGo();
  },
};

if (import.meta.main) {
  try {
    await scenarios[process.argv[2]!]!();
    await tick();
    await tick();
    assert.deepEqual(unhandled.map(String), [], "nothing is left unhandled");
    process.exit(0);
  } catch (error) {
    console.error(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
    process.exit(1);
  }
}
