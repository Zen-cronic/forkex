import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Ledger } from "../src/core/ledger.ts";
import { serve } from "../src/service/server.ts";
import { ForkTallie } from "../src/client/index.ts";
import { neverCopied } from "./memory-of.ts";

// To the child, a fork looks like this: the same process and memory, at an address the worker gives another name.
let machine: string | undefined;
let host = false;
const ledger = new Ledger(":memory:");
const options = { whoIs: async () => (machine === undefined ? undefined : { id: machine }), isHost: () => host };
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
  const forktallie = new ForkTallie({ url, run: "fork" });
  const call = () => forktallie.operation("chat", chat, { responseId: ({ id }) => id });
  machine = "source";
  await call();
  await forktallie.close();
  machine = "child";
  await Promise.all([call(), call(), call()]);
  await forktallie.close();
  ledger.expect("fork", [{ machine: "source", from: null }, { machine: "child", from: "source", at: Date.now() }]);
  const report = ledger.report("fork");
  assert.equal(report.verdict, "VERIFIED");
  assert.deepEqual(report.epochs.map(({ machine: m, at, operations }) => [m, at, operations]), [["source", null, 1], ["child", 1, 3]]);
});

test("operations that start together share one first epoch", async () => {
  machine = "alone";
  const forktallie = new ForkTallie({ url, run: "together" });
  await Promise.all([1, 2, 3, 4].map(() => forktallie.operation("chat", chat, { responseId: ({ id }) => id })));
  const report = ledger.report("together");
  assert.equal(report.epochs.length, 1);
  assert.deepEqual(report.operations.map(({ seq }) => seq), [1, 2, 3, 4]);
});

test("a failed operation is settled, thrown on, and left unverified", async () => {
  machine = "alone";
  const forktallie = new ForkTallie({ url, run: "failed" });
  await assert.rejects(forktallie.operation("chat", async () => { throw new Error("no answer"); }), /no answer/);
  assert.deepEqual(ledger.report("failed").problems.map(({ kind }) => kind), ["uncertain", "unclosed", "undeclared"]);
});

test("a machine cannot read evidence or say what to expect", async () => {
  machine = "source";
  for (const [method, path] of [["GET", "/forktallie/report?run=fork"], ["GET", "/forktallie/deliveries"], ["POST", "/forktallie/expect?run=fork"]] as const) {
    assert.equal((await fetch(url + path, { method, ...(method === "POST" ? { body: "[]" } : {}) })).status, 403);
  }
  machine = undefined;
  assert.equal((await fetch(`${url}/forktallie/report?run=fork`)).status, 403, "a caller nobody knows is not the host");
  assert.equal((await asHost("/forktallie/report?run=fork")).status, 200);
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
  assert.equal((await asHost("/forktallie/deliveries?machine=source")).status, 200);
  assert.equal((await asHost("/forktallie/traces?run=fork&machine=source")).status, 200);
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
    const forktallie = new ForkTallie({ url: `http://127.0.0.1:${port}`, run: "missed", onProblem: (error) => problems.push(error) });
    const call = () => forktallie.operation("chat", chat, { responseId: ({ id }) => id });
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
    const forktallie = new ForkTallie({ url, run: "unclosed" });
    const call = () => forktallie.operation("chat", chat, { responseId: ({ id }) => id });
    ledger.expect("unclosed", [{ machine: "alone", from: null }]);
    await call();
    down = true;
    await call();
    await forktallie.close();
    assert.deepEqual(kindsOf("unclosed"), ["unclosed"]);
    down = false;
    await forktallie.close();
    assert.deepEqual(kindsOf("unclosed"), ["missed"]);
  });
});

test("a client whose only operation was missed says so when it closes", async () => {
  machine = "alone";
  let down = true;
  await whileFlaky(() => down, async () => {
    const forktallie = new ForkTallie({ url, run: "only-missed" });
    await forktallie.operation("chat", chat);
    down = false;
    await forktallie.close();
    ledger.expect("only-missed", [{ machine: "alone", from: null }]);
    assert.deepEqual(kindsOf("only-missed"), ["missed"]);
  });
});

test("a settlement lost on the way is sent again at the close", async () => {
  machine = "alone";
  let down = false;
  await whileFlaky(() => down, async () => {
    const forktallie = new ForkTallie({ url, run: "resent" });
    ledger.expect("resent", [{ machine: "alone", from: null }]);
    await forktallie.operation("chat", async () => {
      down = true;
      return chat();
    }, { responseId: ({ id }) => id });
    down = false;
    await forktallie.close();
    assert.deepEqual([ledger.report("resent").verdict, ledger.report("resent").count], ["VERIFIED", 1]);
  });
});

test("a fork that lost its settlement of an inherited call is not verified until it gets through", async () => {
  let down = false;
  await whileFlaky(() => down, async () => {
    const forktallie = new ForkTallie({ url, run: "inherited" });
    ledger.expect("inherited", [{ machine: "source", from: null }, { machine: "child", from: "source", at: Date.now() }]);
    machine = "source";
    await forktallie.operation("chat", async ({ key }) => {
      // The capture falls here. The source goes on by itself, and this process is the child from now on.
      const [epoch, seq] = [key!.slice(0, key!.lastIndexOf("#")), Number(key!.slice(key!.lastIndexOf("#") + 1))];
      ledger.settle("source", { run: "inherited", epoch, seq, current: epoch, last: seq, nonce: "source-settles", outcome: "ok", response: "source-answer" });
      ledger.present("source", { run: "inherited", epoch, last: seq, nonce: "source-closes", ...neverCopied, missed: 0, open: [] });
      machine = "child";
      down = true;
      return chat();
    }, { responseId: ({ id }) => id });
    down = false;
    await forktallie.operation("chat", chat, { responseId: ({ id }) => id });
    assert.ok(kindsOf("inherited").includes("uncertain"));
    await forktallie.close();
    assert.deepEqual([ledger.report("inherited").verdict, ledger.report("inherited").count], ["VERIFIED", 3]);
  });
});

test("a bad input or answer id never reaches the agent", async () => {
  machine = "alone";
  const problems: unknown[] = [];
  const forktallie = new ForkTallie({ url, run: "guarded", onProblem: (error) => { problems.push(error); throw new Error("a careless handler"); } });
  const answer = await forktallie.operation("chat", chat, { input: 1n, responseId: () => { throw new Error("no id"); } });
  assert.match(answer.id, /^msg-/);
  assert.equal(problems.length, 2);
});

test("a close gives up on an operation that never ends, and leaves the machine open", async () => {
  machine = "alone";
  const problems: unknown[] = [];
  const forktallie = new ForkTallie({ url, run: "stuck", onProblem: (error) => problems.push(error) });
  ledger.expect("stuck", [{ machine: "alone", from: null }]);
  void forktallie.operation("chat", () => new Promise(() => {}));
  await forktallie.close({ within: 50 });
  assert.equal(problems.length, 1);
  assert.ok(kindsOf("stuck").includes("unclosed"));
});

test("nothing starts while the ledger is being told this machine is done", async () => {
  const order: string[] = [];
  const answers: (() => void)[] = [];
  const forktallie = new ForkTallie({ url: "", run: "r" }, {
    send: (path) => new Promise((resolve) => {
      order.push(path);
      answers.push(() => resolve({ status: 200, text: JSON.stringify(path.endsWith("claim") ? { granted: { epoch: "e", seq: 1 } } : { epoch: "e" }) }));
    }),
    random: () => "random",
    wait: () => new Promise(() => {}),
  });
  const next = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  const closing = forktallie.close();
  void forktallie.operation("chat", chat);
  await next();
  assert.deepEqual(order, ["/forktallie/present"]);
  answers.shift()!();
  await closing;
  await next();
  assert.deepEqual(order, ["/forktallie/present", "/forktallie/claim"]);
});

const tellAs = async (who: string, path: string, body: object): Promise<{ status: number; answer: any }> => {
  machine = who;
  const answer = await fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: answer.status, answer: await answer.json().catch(() => undefined) };
};
const expectAsHost = async (run: string, machines: object[]): Promise<number> => {
  host = true;
  machine = undefined;
  try {
    return (await fetch(`${url}/forktallie/expect?run=${encodeURIComponent(run)}`, { method: "POST", body: JSON.stringify(machines) })).status;
  } finally {
    host = false;
  }
};

test("a run name of 128 characters works all the way, a fork's claim included (A8)", async () => {
  const run = "n".repeat(128);
  const claim = (who: string, epoch: string | null, last: number, nonce: string) =>
    tellAs(who, "/forktallie/claim", { run, epoch, last, nonce, name: "chat", input: "h", missed: 0, open: [] });
  const finish = async (who: string, { epoch, seq }: { epoch: string; seq: number }): Promise<void> => {
    assert.equal((await tellAs(who, "/forktallie/settle", { run, epoch, seq, current: epoch, last: seq, nonce: `${who}-long-settle`, outcome: "ok", response: `${who}-answer` })).status, 200);
    assert.equal((await tellAs(who, "/forktallie/present", { run, epoch, last: seq, nonce: `${who}-long-close`, ...neverCopied, missed: 0, open: [] })).status, 200);
  };
  const first = await claim("source", null, 0, "source-long-claim");
  assert.equal(first.status, 200);
  await finish("source", first.answer.granted);
  assert.ok((await expectAsHost(run, [{ machine: "source", from: null }, { machine: "child", from: "source", at: Date.now() }])) < 300);
  const moved = await claim("child", first.answer.granted.epoch, 1, "child-long-claim-1");
  assert.equal(moved.status, 200);
  const second = await claim("child", moved.answer.forked.epoch, 0, "child-long-claim-2");
  assert.equal(second.status, 200);
  await finish("child", second.answer.granted);
  machine = undefined;
  const read = await asHost(`/forktallie/report?run=${run}`);
  assert.equal(read.status, 200);
  const report = await read.json() as { verdict: string; count: number };
  assert.deepEqual([report.verdict, report.count], ["VERIFIED", 2]);
});

test("a run name of 129 characters is refused everywhere (A8)", async () => {
  const run = "n".repeat(129);
  // An epoch that is really there, where the ledger takes the name, so only the name can be what is refused.
  let at = { epoch: "none", seq: 1 };
  try {
    const answer = ledger.claim("source", { run, epoch: null, last: 0, nonce: "too-long-before", name: "chat", input: "h", missed: 0, open: [] });
    if ("granted" in answer) at = answer.granted;
  } catch { /* The ledger may refuse it as well. */ }
  const statuses = {
    claim: (await tellAs("source", "/forktallie/claim", { run, epoch: null, last: 0, nonce: "too-long-claim", name: "chat", input: "h", missed: 0, open: [] })).status,
    settle: (await tellAs("source", "/forktallie/settle", { run, ...at, current: at.epoch, last: at.seq, nonce: "too-long-settle", outcome: "ok", response: "x" })).status,
    present: (await tellAs("source", "/forktallie/present", { run, epoch: null, last: 0, nonce: "too-long-present", ...neverCopied, missed: 0, open: [] })).status,
    expect: await expectAsHost(run, [{ machine: "source", from: null }]),
  };
  assert.deepEqual(statuses, { claim: 400, settle: 400, present: 400, expect: 400 });
});

/** Reads as the host from a service of its own, whose ledger already holds these traces. */
async function reading(stored: Ledger, work: (get: (path: string, ...machines: string[]) => Promise<Response>) => Promise<void>): Promise<void> {
  const own = serve(stored, { whoIs: async () => undefined, isHost: () => true });
  await new Promise<void>((resolve) => own.listen(0, "127.0.0.1", resolve));
  try {
    await work((path, ...machines) => fetch(`http://127.0.0.1:${(own.address() as AddressInfo).port}/forktallie/${path}?run=r&${machines.map((name) => `machine=${name}`).join("&")}`));
  } finally {
    own.close();
    stored.close();
  }
}
const tracesOf = (name: string): string =>
  JSON.stringify({ resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "t", spanId: name, name: "é".repeat(200), startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }] });

test("a read of too many stored traces is refused, and a smaller one is not (A9)", async () => {
  const size = Buffer.byteLength(tracesOf("a"));
  const stored = new Ledger(":memory:", Date.now, { perMachine: size * 2, perRead: size * 2 });
  for (const name of ["a", "b", "c"]) stored.deliver(name, tracesOf(name));
  await reading(stored, async (get) => {
    for (const path of ["deliveries", "traces"]) {
      assert.equal((await get(path, "a")).status, 200, `${path}: one machine`);
      const both = await get(path, "a", "b");
      assert.equal(both.status, 200, `${path}: exactly at the limit`);
      const text = await both.text();
      for (const name of ["a", "b"]) assert.ok(text.includes(`"${name}"`) || text.includes(`\\"${name}\\"`), `${path}: ${name} was read`);
      assert.equal((await get(path, "a", "a", "a")).status, 200, `${path}: a machine named again is one machine`);
      const refused = await get(path, "a", "b", "c");
      assert.equal(refused.status, 413, `${path}: over the limit`);
      const { error } = await refused.json() as { error: string };
      assert.match(error, /fewer machines/i);
    }
  });
});

test("without limits of its own, a ledger reads 64 MiB at a time (A9)", async () => {
  const stored = new Ledger(":memory:");
  const large = (name: string) => JSON.stringify({ resourceSpans: [], filler: name.repeat(33 * 1024 * 1024) });
  for (const name of ["a", "b"]) stored.deliver(name, large(name));
  await reading(stored, async (get) => {
    const two = await get("deliveries", "a", "b");
    await two.body?.cancel();
    assert.equal(two.status, 413);
  });
});

test("a start time that is no number does not spoil a later read (A10)", async () => {
  for (const [index, start] of ["abc", "", "1.5", "-1", "0x10", " 1"].entries()) {
    const who = `odd-${index}`;
    const { status } = await tellAs(who, "/v1/traces", { resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "t", spanId: "s", name: "x", startTimeUnixNano: start, endTimeUnixNano: "2" }, { traceId: "t", spanId: "s2", name: "y", startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }] });
    assert.ok(status === 200 || status === 400, `${JSON.stringify(start)} is taken or refused, not ${status}`);
    machine = undefined;
    assert.equal((await asHost(`/forktallie/traces?run=odd&machine=${who}`)).status, 200, `after ${JSON.stringify(start)}`);
  }
});

// E10: forks that are announced before they are made

const postAsHost = async (path: string, body: unknown): Promise<number> => {
  host = true;
  machine = undefined;
  try {
    return (await fetch(url + path, { method: "POST", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) })).status;
  } finally {
    host = false;
  }
};
const announcement = { id: "fork-1", source: "source", count: 2 };
const forks = [{ machine: "child-1", from: "source", at: 1000 }, { machine: "child-2", from: "source", at: 1000 }];
/** The longest id this service takes in a declaration. */
const longest = 512;

test("E10.5: the host may announce a fork, and the same again", async () => {
  for (const time of ["first", "second"]) assert.equal(await postAsHost("/forktallie/forking?run=announced", announcement), 200, time);
  assert.deepEqual(kindsOf("announced").filter((kind) => kind === "forking"), ["forking"]);
});

test("E10.5: a machine that announces gets the refusal it gets for a declaration, and nothing is kept", async () => {
  const refusal = async (who: string | undefined, route: string, body: unknown): Promise<[number, string]> => {
    machine = who;
    const answer = await fetch(`${url}/forktallie/${route}?run=not-the-host`, { method: "POST", body: JSON.stringify(body) });
    return [answer.status, await answer.text()];
  };
  for (const who of ["source", undefined]) {
    const expected = await refusal(who, "expect", forks);
    assert.equal(expected[0], 403);
    assert.deepEqual(await refusal(who, "forking", announcement), expected, who ?? "a caller nobody knows");
  }
  assert.deepEqual(kindsOf("not-the-host"), ["undeclared"]);
});

for (const [what, body] of [
  ["no id", { source: "source", count: 2 }],
  ["an empty id (derived)", { ...announcement, id: "" }],
  ["an id that is not text (derived)", { ...announcement, id: 7 }],
  ["an id that is too long", { ...announcement, id: "i".repeat(longest + 1) }],
  ["no source", { id: "fork-1", count: 2 }],
  ["an empty source (derived)", { ...announcement, source: "" }],
  ["a source that is not text (derived)", { ...announcement, source: null }],
  ["a source that is too long", { ...announcement, source: "s".repeat(longest + 1) }],
  ["no count", { id: "fork-1", source: "source" }],
  ["a count of 0", { ...announcement, count: 0 }],
  ["a count of -1", { ...announcement, count: -1 }],
  ["a count of 1.5", { ...announcement, count: 1.5 }],
  ["a count that is text", { ...announcement, count: "2" }],
  ["a list for a body (derived)", [announcement]],
  ["null for a body (derived)", null],
  ["a body that is not JSON (derived)", "{"],
] as const) {
  test(`E10.5: an announcement with ${what} is a 400, and nothing is kept`, async () => {
    assert.equal(await postAsHost("/forktallie/forking?run=malformed", body), 400);
    assert.deepEqual(kindsOf("malformed"), ["undeclared"]);
  });
}

test("E10.5 (derived): an id and a source of the greatest length are taken, and the declaration can name them", async () => {
  const long = { id: "i".repeat(longest), source: "s".repeat(longest), count: 1 };
  assert.equal(await postAsHost("/forktallie/forking?run=long-ids", long), 200);
  assert.equal(await postAsHost(`/forktallie/expect?run=long-ids&forking=${long.id}`, [{ machine: "child", from: long.source, at: 1000 }]), 200);
  assert.ok(!kindsOf("long-ids").includes("forking"));
});

test("E10.5 (derived): an announcement needs a run, whose name is no longer than anywhere else", async () => {
  for (const query of ["", "?run=", `?run=${"n".repeat(129)}`]) assert.equal(await postAsHost(`/forktallie/forking${query}`, announcement), 400, query.slice(0, 12));
});

test("E10.2 (derived): the same id with another count is a 400 at the service", async () => {
  assert.equal(await postAsHost("/forktallie/forking?run=changed", announcement), 200);
  assert.equal(await postAsHost("/forktallie/forking?run=changed", { ...announcement, count: 3 }), 400);
});

test("E10.3: a declaration names its announcement in the query, and is accepted twice", async () => {
  // An id with characters that have a meaning in a query.
  const id = "fork 1&run=x+%";
  const path = `/forktallie/expect?run=fulfilled&forking=${encodeURIComponent(id)}`;
  assert.equal(await postAsHost("/forktallie/forking?run=fulfilled", { ...announcement, id }), 200);
  assert.deepEqual(kindsOf("fulfilled").filter((kind) => kind === "forking"), ["forking"]);
  for (const time of ["first", "second"]) assert.equal(await postAsHost(path, forks), 200, time);
  assert.deepEqual(kindsOf("fulfilled").filter((kind) => kind === "forking"), []);
  assert.deepEqual([...ledger.sources("fulfilled").keys()].sort(), ["child-1", "child-2"]);
});

for (const [what, id, machines] of [
  ["an id nobody announced", "fork-9", forks],
  ["a wrong number of forks", "fork-1", forks.slice(1)],
  ["a wrong source", "fork-1", forks.map((fork) => ({ ...fork, from: "other" }))],
] as const) {
  test(`E10.3: a declaration with ${what} is a 400 and declares nothing`, async () => {
    const run = `refused-${what.replaceAll(" ", "-")}`;
    assert.equal(await postAsHost(`/forktallie/forking?run=${run}`, announcement), 200);
    assert.equal(await postAsHost(`/forktallie/expect?run=${run}&forking=${id}`, machines), 400);
    assert.equal(ledger.sources(run).size, 0);
    assert.ok(kindsOf(run).includes("forking"));
  });
}

test("E10.8: a declaration that names an open announcement and a machine declared before is a 400 and declares nothing", async () => {
  assert.equal(await postAsHost("/forktallie/expect?run=declared-before", forks.slice(1)), 200);
  assert.equal(await postAsHost("/forktallie/forking?run=declared-before", announcement), 200);
  assert.equal(await postAsHost("/forktallie/expect?run=declared-before&forking=fork-1", forks), 400);
  assert.deepEqual([...ledger.sources("declared-before").keys()], ["child-2"]);
  assert.ok(kindsOf("declared-before").includes("forking"));
});

// F1

test("F1: an announcement is answered with its own id, the first time and again", async () => {
  // An id with characters that JSON and a query treat in their own way.
  for (const id of ["fork-1", 'a "quoted" id\\&x=1']) {
    for (const time of ["first", "second"]) {
      host = true;
      try {
        const answer = await fetch(`${url}/forktallie/forking?run=answered`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...announcement, id }) });
        assert.deepEqual([answer.status, await answer.json()], [200, { forking: id }], time);
      } finally {
        host = false;
      }
    }
  }
});

// F13 and F15: machines that replace another

const rolledBack = { machine: "new", from: "old", at: 1000, replaces: "old" };

test("F13, F15: the host may say what a machine replaces, twice, and reads it in the report", async () => {
  assert.equal(await postAsHost("/forktallie/expect?run=rolled-back", [{ machine: "old", from: null }]), 200);
  for (const time of ["first", "second"]) assert.equal(await postAsHost("/forktallie/expect?run=rolled-back", [rolledBack]), 200, time);
  const { machines } = await (await asHost("/forktallie/report?run=rolled-back")).json() as { machines?: unknown };
  assert.deepEqual(machines, [{ machine: "old", from: null, replaces: null }, { machine: "new", from: "old", replaces: "old" }]);
});

for (const [what, wrong] of [
  ["an empty text", { ...rolledBack, replaces: "" }],
  ["a number", { ...rolledBack, replaces: 7 }],
  ["null", { ...rolledBack, replaces: null }],
  ["a list", { ...rolledBack, replaces: ["old"] }],
  ["a text that is too long (derived)", { ...rolledBack, replaces: "o".repeat(longest + 1) }],
  ["a machine, though it is a first machine itself", { machine: "new", from: null, replaces: "old" }],
  ["itself", { ...rolledBack, replaces: "new" }],
  ["a machine the run has not declared", { ...rolledBack, replaces: "nobody" }],
  ["a machine first declared in the same request", { ...rolledBack, replaces: "beside" }],
] as const) {
  test(`F13: a machine that is said to replace ${what} is a 400, and nothing is declared`, async () => {
    const run = `replaces-${what.replaceAll(/[^a-z]+/g, "-")}`;
    assert.equal(await postAsHost(`/forktallie/expect?run=${run}`, [{ machine: "old", from: null }]), 200);
    assert.equal(await postAsHost(`/forktallie/expect?run=${run}`, [{ machine: "beside", from: "old", at: 1000 }, wrong]), 400);
    assert.deepEqual(ledger.declared(run), ["old"]);
  });
}

for (const [what, again] of [["another machine", { ...rolledBack, replaces: "older" }], ["none", { machine: "new", from: "old", at: 1000 }]] as const) {
  test(`F13: a machine said to replace one, and then ${what}, is a 400`, async () => {
    const path = `/forktallie/expect?run=replaces-changed-to-${what.replace(" ", "-")}`;
    assert.equal(await postAsHost(path, [{ machine: "older", from: null }, { machine: "old", from: "older", at: 500 }]), 200);
    assert.equal(await postAsHost(path, [rolledBack]), 200);
    assert.equal(await postAsHost(path, [again]), 400);
    assert.equal(await postAsHost(path, [rolledBack]), 200, "the first still stands");
  });
}

// H2

test("H2: a declaration is answered with its machines, in its order, the first time and again", async () => {
  const machines = [{ machine: "z", from: null }, { machine: "b", from: "z", at: 1000 }, { machine: "a", from: "z", at: 1000 }];
  for (const [body, ids] of [[machines, ["z", "b", "a"]], [machines, ["z", "b", "a"]], [machines.slice(1).reverse(), ["a", "b"]], [[], []]] as const) {
    host = true;
    try {
      const answer = await fetch(`${url}/forktallie/expect?run=answered-machines`, { method: "POST", body: JSON.stringify(body) });
      assert.deepEqual([answer.status, await answer.json()], [200, { expected: ids }]);
    } finally {
      host = false;
    }
  }
});
