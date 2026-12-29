import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Ledger } from "../src/core/ledger.ts";
import { serve } from "../src/service/server.ts";
import { Forkline } from "../src/client/index.ts";

// To the child, a fork looks like this: the same process and memory, at an address the worker gives another name.
let machine: string | undefined;
const ledger = new Ledger(":memory:");
const server = serve(ledger, async () => machine);
let url = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

let responses = 0;
const chat = async () => ({ id: `msg-${++responses}` });

test("the client moves to its own epoch at its first operation after a fork", async () => {
  const forkline = new Forkline({ url, run: "fork" });
  const call = () => forkline.operation("chat", chat, { responseId: ({ id }) => id });
  machine = "source";
  await call();
  machine = "child";
  await Promise.all([call(), call(), call()]);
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
  assert.deepEqual(ledger.report("failed").problems.map(({ kind }) => kind), ["uncertain"]);
});

test("a machine cannot read evidence or say what to expect", async () => {
  machine = "source";
  for (const [method, path] of [["GET", "/forkline/report?run=fork"], ["GET", "/forkline/deliveries"], ["POST", "/forkline/expect?run=fork"]] as const) {
    assert.equal((await fetch(url + path, { method, ...(method === "POST" ? { body: "[]" } : {}) })).status, 403);
  }
  machine = undefined;
  assert.equal((await fetch(`${url}/forkline/report?run=fork`)).status, 200);
});

test("a body that is not OTLP is refused", async () => {
  machine = "source";
  const post = (body: string, type = "application/json") => fetch(`${url}/v1/traces`, { method: "POST", headers: { "content-type": type }, body });
  assert.equal((await post("{")).status, 400);
  assert.equal((await post("{}")).status, 400);
  assert.equal((await post("x", "application/x-protobuf")).status, 415);
});

test("with the ledger out of reach the agent still works, and the run says what it missed", async () => {
  machine = "alone";
  let down = true;
  const flaky = serve(ledger, async () => machine);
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
    assert.deepEqual(report.problems.map(({ kind }) => kind), ["missed"]);
  } finally {
    globalThis.fetch = real;
    flaky.close();
  }
});
