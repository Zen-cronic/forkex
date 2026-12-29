import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Ledger } from "../src/core/ledger.ts";
import { serve } from "../src/service/server.ts";
import { Forkline } from "../src/client/index.ts";

// To the child, a fork looks like this: the same process and memory, at an address the worker gives another name.
let machine: string | undefined;
let host = false;
const ledger = new Ledger(":memory:");
const options = { whoIs: async () => machine, isHost: () => host };
const server = serve(ledger, options);
let url = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const asHost = async (path: string): Promise<Response> => {
  host = true;
  try {
    return await fetch(url + path);
  } finally {
    host = false;
  }
};

let responses = 0;
const chat = async () => ({ id: `msg-${++responses}` });

test("the client moves to its own epoch at its first operation after a fork", async () => {
  const forkline = new Forkline({ url, run: "fork" });
  const call = () => forkline.operation("chat", chat, { responseId: ({ id }) => id });
  machine = "source";
  await call();
  await forkline.close();
  machine = "child";
  await Promise.all([call(), call(), call()]);
  await forkline.close();
  ledger.expect("fork", [{ machine: "source", from: null }, { machine: "child", from: "source", at: Date.now() }]);
  const report = ledger.report("fork");
  assert.equal(report.verdict, "VERIFIED");
  assert.deepEqual(report.epochs.map(({ machine: m, at, operations }) => [m, at, operations]), [["source", null, 1], ["child", 1, 3]]);
});

test("operations that start together share one first epoch", async () => {
  machine = "alone";
  const forkline = new Forkline({ url, run: "together" });
  await Promise.all([1, 2, 3, 4].map(() => forkline.operation("chat", chat, { responseId: ({ id }) => id })));
  const report = ledger.report("together");
  assert.equal(report.epochs.length, 1);
  assert.deepEqual(report.operations.map(({ seq }) => seq), [1, 2, 3, 4]);
});

test("a failed operation is settled, thrown on, and left unverified", async () => {
  machine = "alone";
  const forkline = new Forkline({ url, run: "failed" });
  await assert.rejects(forkline.operation("chat", async () => { throw new Error("no answer"); }), /no answer/);
  assert.deepEqual(ledger.report("failed").problems.map(({ kind }) => kind), ["uncertain", "unclosed", "undeclared"]);
});

test("a machine cannot read evidence or say what to expect", async () => {
  machine = "source";
  for (const [method, path] of [["GET", "/forkline/report?run=fork"], ["GET", "/forkline/deliveries"], ["POST", "/forkline/expect?run=fork"]] as const) {
    assert.equal((await fetch(url + path, { method, ...(method === "POST" ? { body: "[]" } : {}) })).status, 403);
  }
  machine = undefined;
  assert.equal((await fetch(`${url}/forkline/report?run=fork`)).status, 403, "a caller nobody knows is not the host");
  assert.equal((await asHost("/forkline/report?run=fork")).status, 200);
});

test("a body that is not OTLP is refused", async () => {
  machine = "source";
  const post = (body: string, type = "application/json") => fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": type }, body });
  assert.equal((await post("{")).status, 400);
  assert.equal((await post("{}")).status, 400);
  assert.equal((await post("x", "application/x-protobuf")).status, 415);
  assert.equal((await post('{"resourceSpans":[{}]}')).status, 400);
  assert.equal((await post('{"resourceSpans":[{"resource":{"attributes":{}},"scopeSpans":[]}]}')).status, 400);
  assert.equal((await post(`{"resourceSpans":[],"x":${"[".repeat(200_000)}${"]".repeat(200_000)}}`)).status, 400);
  // What was refused was not kept, so the host can still read.
  assert.equal((await asHost("/forkline/deliveries?machine=source")).status, 200);
  assert.equal((await asHost("/forkline/traces?run=fork&machine=source")).status, 200);
});

test("with the ledger out of reach the agent still works, and the run says what it missed", async () => {
  machine = "alone";
  let down = true;
  const flaky = serve(ledger, options);
  await new Promise<void>((resolve) => flaky.listen(0, "127.0.0.1", resolve));
  const port = (flaky.address() as AddressInfo).port;
  const real = globalThis.fetch;
  globalThis.fetch = (...args) => (down ? Promise.reject(new Error("down")) : real(...args));
  try {
    const problems: unknown[] = [];
    const forkline = new Forkline({ url: `http://127.0.0.1:${port}`, run: "missed", onProblem: (error) => problems.push(error) });
    const call = () => forkline.operation("chat", chat, { responseId: ({ id }) => id });
    assert.match((await call()).id, /^msg-/);
    assert.equal(problems.length, 1);
    down = false;
    await call();
    await call();
    const report = ledger.report("missed");
    assert.equal(report.count, 2);
    assert.deepEqual(report.problems.map(({ kind }) => kind), ["missed", "unclosed", "undeclared"]);
  } finally {
    globalThis.fetch = real;
    flaky.close();
  }
});

/** Fails every request while `down()`. */
async function whileFlaky(down: () => boolean, work: () => Promise<void>): Promise<void> {
  const real = globalThis.fetch;
  globalThis.fetch = (...args) => (down() ? Promise.reject(new Error("down")) : real(...args));
  try {
    await work();
  } finally {
    globalThis.fetch = real;
  }
}
const kindsOf = (run: string): string[] => ledger.report(run).problems.map(({ kind }) => kind);

test("work whose close never arrives is not verified", async () => {
  machine = "alone";
  let down = false;
  await whileFlaky(() => down, async () => {
    const forkline = new Forkline({ url, run: "unclosed" });
    const call = () => forkline.operation("chat", chat, { responseId: ({ id }) => id });
    ledger.expect("unclosed", [{ machine: "alone", from: null }]);
    await call();
    down = true;
    await call();
    await forkline.close();
    assert.deepEqual(kindsOf("unclosed"), ["unclosed"]);
    down = false;
    await forkline.close();
    assert.deepEqual(kindsOf("unclosed"), ["missed"]);
  });
});

test("a client whose only operation was missed says so when it closes", async () => {
  machine = "alone";
  let down = true;
  await whileFlaky(() => down, async () => {
    const forkline = new Forkline({ url, run: "only-missed" });
    await forkline.operation("chat", chat);
    down = false;
    await forkline.close();
    ledger.expect("only-missed", [{ machine: "alone", from: null }]);
    assert.deepEqual(kindsOf("only-missed"), ["missed"]);
  });
});

test("a settlement lost on the way is sent again at the close", async () => {
  machine = "alone";
  let down = false;
  await whileFlaky(() => down, async () => {
    const forkline = new Forkline({ url, run: "resent" });
    ledger.expect("resent", [{ machine: "alone", from: null }]);
    await forkline.operation("chat", async () => {
      down = true;
      return chat();
    }, { responseId: ({ id }) => id });
    down = false;
    await forkline.close();
    assert.deepEqual([ledger.report("resent").verdict, ledger.report("resent").count], ["VERIFIED", 1]);
  });
});

test("a fork that lost its settlement of an inherited call is not verified until it gets through", async () => {
  let down = false;
  await whileFlaky(() => down, async () => {
    const forkline = new Forkline({ url, run: "inherited" });
    ledger.expect("inherited", [{ machine: "source", from: null }, { machine: "child", from: "source", at: Date.now() }]);
    machine = "source";
    await forkline.operation("chat", async ({ key }) => {
      // The capture falls here. The source goes on by itself, and this process is the child from now on.
      const [epoch, seq] = [key!.slice(0, key!.lastIndexOf("#")), Number(key!.slice(key!.lastIndexOf("#") + 1))];
      ledger.settle("source", { run: "inherited", epoch, seq, current: epoch, last: seq, nonce: "source-settles", outcome: "ok", response: "source-answer" });
      ledger.present("source", { run: "inherited", epoch, last: seq, nonce: "source-closes", missed: 0, open: [] });
      machine = "child";
      down = true;
      return chat();
    }, { responseId: ({ id }) => id });
    down = false;
    await forkline.operation("chat", chat, { responseId: ({ id }) => id });
    assert.ok(kindsOf("inherited").includes("uncertain"));
    await forkline.close();
    assert.deepEqual([ledger.report("inherited").verdict, ledger.report("inherited").count], ["VERIFIED", 3]);
  });
});

test("a bad input or answer id never reaches the agent", async () => {
  machine = "alone";
  const problems: unknown[] = [];
  const forkline = new Forkline({ url, run: "guarded", onProblem: (error) => { problems.push(error); throw new Error("a careless handler"); } });
  const answer = await forkline.operation("chat", chat, { input: 1n, responseId: () => { throw new Error("no id"); } });
  assert.match(answer.id, /^msg-/);
  assert.equal(problems.length, 2);
});

test("a close gives up on an operation that never ends, and leaves the machine open", async () => {
  machine = "alone";
  const problems: unknown[] = [];
  const forkline = new Forkline({ url, run: "stuck", onProblem: (error) => problems.push(error) });
  ledger.expect("stuck", [{ machine: "alone", from: null }]);
  void forkline.operation("chat", () => new Promise(() => {}));
  await forkline.close({ within: 50 });
  assert.equal(problems.length, 1);
  assert.ok(kindsOf("stuck").includes("unclosed"));
});

test("nothing starts while the ledger is being told this machine is done", async () => {
  const order: string[] = [];
  const answers: (() => void)[] = [];
  const forkline = new Forkline({ url: "", run: "r" }, {
    send: (path) => new Promise((resolve) => {
      order.push(path);
      answers.push(() => resolve({ status: 200, text: JSON.stringify(path.endsWith("claim") ? { granted: { epoch: "e", seq: 1 } } : { epoch: "e" }) }));
    }),
    random: () => "random",
    wait: () => new Promise(() => {}),
  });
  const next = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const closing = forkline.close();
  void forkline.operation("chat", chat);
  await next();
  assert.deepEqual(order, ["/forkline/present"]);
  answers.shift()!();
  await closing;
  await next();
  assert.deepEqual(order, ["/forkline/present", "/forkline/claim"]);
});
