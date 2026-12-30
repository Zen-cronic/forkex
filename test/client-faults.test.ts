// S4, as far as keys go, and N1 to N9: what the client does after lost, broken and contradicting answers, and where its requests go.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Forkex, type Outside } from "../src/client/index.ts";
import type { Report } from "../src/core/ledger.ts";
import { operationOf } from "./process.ts";
import { detailsOf, Workers } from "./workers.ts";
import { World } from "./world.ts";

const kinds = ({ problems }: Report): string[] => problems.map(({ kind }) => kind);
const said = ({ verdict, count, epochs, problems }: Report): string => `${verdict} ${count} in ${epochs.length} epochs ${problems.map(({ kind, detail }) => `${kind}: ${detail}`).join("; ")}`;

/** One operation ran without an answer to its claim. A client may still settle it once it gets one. */
const right = (report: Report, count: number): void => { if (report.verdict === "VERIFIED") assert.equal(report.count, count, said(report)); };

/** Every request fails, after it reached the ledger or before, until nothing is on its way or `until` says so. A close is told that its time is up. */
async function allFail(world: World, machine: string, reached: boolean, until: () => boolean = () => false): Promise<void> {
  const process = world.processes.get(machine)!;
  for (let round = 0; round < 60 && !until(); round++) {
    const [next] = [...process.pending].filter(([, { kind }]) => kind === "send" || kind === "wait");
    if (!next) return;
    const [n, { kind }] = next;
    if (kind === "send" && reached) world.reach(machine, n);
    await process.take({ end: n, value: undefined, failed: kind === "send" });
    if (round === 12) for (const limit of world.waiting(machine, (pending) => pending.kind === "limit")) await process.take({ end: limit, value: undefined, failed: false });
  }
}
const bodies = (world: World, path: string): any[] => world.sent.filter((one) => one.path.endsWith(path)).map(({ body }) => body);
const waiting = (world: World, path: string): number[] => world.waiting("A", ({ kind, path: to }) => (path === "call" ? kind === "call" : kind === "send" && to.endsWith(path)));
/** The claim under way is given up: its operation runs without one. */
const claimFails = (world: World, reached: boolean): Promise<void> => {
  const calls = waiting(world, "call").length;
  return allFail(world, "A", reached, () => waiting(world, "call").length > calls);
};

// N1

for (const reached of [true, false]) {
  test(`N1: work after an idle close whose ${reached ? "answer" : "request"} was lost goes on in one epoch, and is VERIFIED`, async () => {
    const world = new World();
    await world.processes.get("A")!.take({ do: "close" });
    await allFail(world, "A", reached);
    await world.work("A", "1");
    await world.work("A", "2");
    await world.close("A");
    const report = world.ledger.report("r");
    assert.ok(!kinds(report).includes("restarted"), said(report));
    assert.deepEqual([report.verdict, report.count, report.epochs.length], ["VERIFIED", 2, 1], said(report));
  });
}

test("N1 (derived): an idle fork whose close got no answer goes on in one epoch too", async () => {
  const world = new World();
  await world.work("A", "1");
  await world.from(await world.point("A"), "B");
  await world.processes.get("B")!.take({ do: "close" });
  await allFail(world, "B", true);
  await world.work("B", "2");
  await world.close("A", "B");
  const report = world.ledger.report("r");
  assert.deepEqual([report.verdict, report.count, report.epochs.length], ["VERIFIED", 2, 2], said(report));
});

test("N1, S1: over several workers, work after an idle close that nobody confirmed is one epoch and no second life", async () => {
  const world = await Workers.of("one", "two");
  await world.processes.get("A")!.take({ do: "close" });
  await allFail(world, "A", true);
  world.move("A", "two");
  await world.work("A", "1");
  await world.close("A");
  const report = world.report();
  assert.deepEqual(detailsOf(report, "twice"), []);
  assert.deepEqual([report.verdict, report.count, report.epochs.length], ["VERIFIED", 1, 1], said(report as unknown as Report));
});

// A client whose outside is written by hand.

type Answer = Awaited<ReturnType<Outside["send"]>>;
type Request = { path: string; body: any };
const ok = (body: unknown): Answer => ({ status: 200, text: JSON.stringify(body) });
const granted = (seq: number, epoch = "e"): Answer => ok({ granted: { epoch, seq } });
const recorded = ok({ settled: "recorded" }), confirmed = ok({ epoch: "e" });
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
/** `reply` answers every request, or loses it when it gives nothing. A close is over once `up` was called. */
function client(reply: (request: Request, nth: number) => Answer | undefined, drawing = "random-value") {
  const sent: Request[] = [], problems: unknown[] = [];
  let end = (): void => {}, drawn = 0;
  const forkex = new Forkex({ url: "", run: "r", onProblem: (error) => { problems.push(error); } }, {
    send: async (path, body) => {
      const request = { path: path.slice(path.lastIndexOf("/") + 1), body: JSON.parse(body) };
      sent.push(request);
      return reply(request, sent.filter((one) => one.path === request.path).length) ?? Promise.reject(new Error("no answer"));
    },
    random: () => `${drawing}-${++drawn}`,
    wait: (_, idle) => (idle ? new Promise((resolve) => { end = resolve; }) : tick()),
  });
  const of = (path: string): any[] => sent.filter((one) => one.path === path).map(({ body }) => body);
  const keys: (string | undefined)[] = [];
  const work = (id: string): Promise<string> => forkex.operation("chat", async ({ key }) => { keys.push(key && operationOf(key)); return id; }, { responseId: (one) => one });
  return { forkex, sent, problems, keys, of, work, up: () => end() };
}

// What the provider is given to tell a repeated call from a new one.

/** The keys of two operations, of which the first asks `asked` times before it is answered. */
async function keysOf(drawing: string, epoch = "e", asked = 1): Promise<string[]> {
  const { forkex } = client(({ path }, nth) => (path === "claim" ? (nth < asked ? undefined : granted(nth - asked + 1, epoch)) : path === "settle" ? recorded : confirmed), drawing), keys: string[] = [];
  for (const id of ["msg-1", "msg-2"]) await forkex.operation("chat", async ({ key }) => { keys.push(key!); return id; }, { responseId: (one) => one });
  return keys;
}

test("S4: two claims that were given one number of one epoch have different keys", async () => {
  const [one, other] = [await keysOf("first-life"), await keysOf("second-life")];
  assert.deepEqual(one.map(operationOf), other.map(operationOf), "control: the same operations");
  assert.equal(new Set([...one, ...other]).size, 4);
});

test("S4: a claim that is repeated with its nonce has the key it would have had, however often it was sent", async () => {
  const once = await keysOf("one-memory");
  assert.deepEqual(await keysOf("one-memory"), once, "two copies of one memory");
  assert.deepEqual(await keysOf("one-memory", "e", 3), once, "answered at the third request");
  assert.notDeepEqual(await keysOf("one-memory", "another-epoch"), once);
});

// N2

for (const [what, broken] of Object.entries<Answer>({
  "a 500": { status: 500, text: '{"error":"broken"}' },
  "a 502 from a proxy": { status: 502, text: "<html>bad gateway</html>" },
  "a 503 with what looks like a confirmation": { status: 503, text: confirmed.text },
  "an empty body": { status: 200, text: "" },
  "a page": { status: 200, text: "<html>hello</html>" },
  "half a body": { status: 200, text: '{"epoch":' },
})) {
  test(`N2: a close answered with ${what} is asked again until it is confirmed`, { timeout: 10_000 }, async () => {
    const { forkex, problems, of, work } = client(({ path }, nth) => (path === "claim" ? granted(1) : path === "settle" ? recorded : nth <= 5 ? broken : confirmed));
    await work("msg-1");
    await forkex.close();
    assert.equal(of("present").length, 6);
    assert.equal(new Set(of("present").map(({ nonce }) => nonce)).size, 1, "it stays one close");
    assert.deepEqual(problems, []);
  });

  test(`N2: a close answered with ${what} until its time is up says so through onProblem`, { timeout: 10_000 }, async () => {
    const one = client(({ path }, nth) => {
      if (path === "present" && nth === 5) one.up();
      return path === "claim" ? granted(1) : path === "settle" ? recorded : broken;
    });
    await one.work("msg-1");
    await one.forkex.close();
    assert.ok(one.of("present").length >= 5, `it was sent ${one.of("present").length} times`);
    assert.ok(one.problems.length >= 1);
  });
}

// N3

const start = async (world: World, operations: number): Promise<void> => {
  for (let n = 0; n < operations; n++) await world.processes.get("A")!.take({ do: "start" });
  assert.equal(waiting(world, "/claim").length, 1, "control: the others wait for the first");
};

test("N3: when the first claim fails, one of those that waited leads and the rest wait again", async () => {
  const world = new World();
  await start(world, 5);
  await claimFails(world, false);
  assert.equal(waiting(world, "/claim").length, 1, "one leads");
  assert.equal(waiting(world, "call").length, 1, "only the one that failed runs");
  await world.run("A");
  await world.finish("A", "1", "2", "3", "4", "5");
  await world.close("A");
  const report = world.ledger.report("r");
  assert.equal(report.epochs.length, 1, said(report));
  assert.ok(!kinds(report).includes("restarted"), said(report));
  right(report, 5);
});

for (const reached of [false, true]) {
  test(`N3: after two failed first claims those that still wait run as missed, when ${reached ? "the answers" : "the claims"} were lost`, async () => {
    const world = new World();
    await start(world, 6);
    for (const time of [1, 2]) {
      assert.equal(waiting(world, "/claim").length, 1, `one leads, time ${time}`);
      await claimFails(world, reached);
    }
    assert.equal(waiting(world, "/claim").length, 0, "nobody leads a third time");
    assert.equal(waiting(world, "call").length, 6, "all of them run");
    await world.finish("A", "1", "2", "3", "4", "5", "6");
    await world.close("A");
    const report = world.ledger.report("r");
    assert.equal(report.verdict, "UNVERIFIED");
    assert.ok(kinds(report).includes("missed"), said(report));
    assert.equal(report.epochs.length, 1, said(report));
  });
}

test("N3 (derived): an operation that starts after two failed first claims asks for itself", async () => {
  const world = new World();
  await start(world, 3);
  for (const _ of [1, 2]) await claimFails(world, false);
  await world.finish("A", "1", "2", "3");
  await world.work("A", "4");
  await world.close("A");
  const report = world.ledger.report("r");
  assert.equal(report.epochs.length, 1, said(report));
  assert.deepEqual(report.operations.filter(({ response }) => response === "4").length, 1, said(report));
});

// N4

test("N4: a close first sends every claim that got no answer again, with its own nonce", async () => {
  let back = false;
  const { forkex, of, sent, work } = client(({ path, body }, nth) => {
    if (path === "claim") return back || nth === 1 ? granted([...new Set(of("claim").map(({ nonce }) => nonce))].indexOf(body.nonce) + 1) : undefined;
    return path === "settle" ? recorded : confirmed;
  });
  await work("msg-1");
  await work("msg-2");
  await work("msg-3");
  const unanswered = new Set(of("claim").slice(1).map(({ nonce }) => nonce));
  assert.equal(unanswered.size, 2, "control: two operations asked in vain");
  const before = sent.length;
  back = true;
  await forkex.close();
  const closing = sent.slice(before), present = closing.findIndex(({ path }) => path === "present");
  assert.deepEqual(new Set(closing.slice(0, present).filter(({ path }) => path === "claim").map(({ body }) => body.nonce)), unanswered);
  assert.equal(closing.filter(({ path }) => path === "claim").length, 2, "once each, since each was answered");
});

test("N4: a claim that gets no valid answer at the close either is told to onProblem", { timeout: 10_000 }, async () => {
  for (const answer of [undefined, ok({}), { status: 500, text: "" }, { status: 400, text: '{"error":"no"}' }]) {
    let closing = false;
    const one = client(({ path }, nth) => {
      if (path === "claim") {
        if (nth > 20) one.up();
        return nth === 1 ? granted(1) : closing ? answer : undefined;
      }
      return path === "settle" ? recorded : confirmed;
    });
    await one.work("msg-1");
    await one.work("msg-2");
    const before = one.problems.length, asked = one.of("claim").length;
    closing = true;
    await one.forkex.close();
    const what = JSON.stringify(answer) ?? "no answer";
    assert.ok(one.problems.length > before, `${what}: the close said nothing`);
    assert.ok(one.of("claim").length > asked, `${what}: the close did not ask again`);
  }
});

test("N4: a close whose machine is not confirmed closed never ends quietly", { timeout: 10_000 }, async () => {
  for (const [what, answer] of [["lost", undefined], ["refused", { status: 400, text: '{"error":"no"}' }], ["an empty object", ok({})], ["null", ok(null)], ["an epoch that is no text", ok({ epoch: 7 })], ["the answer to a settlement", recorded]] as const) {
    const one = client(({ path }, nth) => {
      if (path === "present" && nth === 5) one.up();
      return path === "claim" ? granted(1) : path === "settle" ? recorded : answer;
    });
    await one.work("msg-1");
    await one.forkex.close();
    assert.ok(one.problems.length >= 1, what);
  }
});

test("N4, N5: a run whose claim got no answer closes in one epoch, without a false alarm about a restart", async () => {
  const world = new World();
  await world.processes.get("A")!.take({ do: "start" });
  await claimFails(world, true);
  await world.finish("A", "1");
  await world.close("A");
  const report = world.ledger.report("r");
  right(report, 1);
  assert.equal(report.epochs.length, 1, said(report));
  assert.ok(!kinds(report).includes("restarted") && !kinds(report).includes("unclosed"), said(report));
  assert.deepEqual(new Set(bodies(world, "/claim").map(({ nonce }) => nonce)).size, 1, "it asked for the same operation again");
});

// N5

test("N5: after all replies to the first claim are lost, the next operation finds its epoch and gets another number", async () => {
  const world = new World();
  await world.processes.get("A")!.take({ do: "start" });
  await claimFails(world, true);
  const lost = world.sent[0]!.answer.granted as { epoch: string; seq: number };
  await world.finish("A", "1");
  const call = await world.begin("A"), key = operationOf(world.processes.get("A")!.pending.get(call)!.path);
  assert.ok(key.startsWith(`${lost.epoch}#`), `${key} is in ${lost.epoch}`);
  assert.notEqual(key, `${lost.epoch}#${lost.seq}`, "that number is the lost operation's");
  await world.end("A", call, "2");
  await world.work("A", "3");
  await world.close("A");
  const report = world.ledger.report("r");
  assert.equal(report.epochs.length, 1, said(report));
  assert.ok(!kinds(report).includes("restarted"), said(report));
  right(report, 3);
  assert.notEqual(report.operations.find(({ seq }) => seq === lost.seq)!.response, "2");
});

// N6

for (const [what, wrong] of [
  ["another epoch than the one it asked in", granted(2, "other")],
  ["a number that it had before", granted(1)],
] as const) {
  test(`N6: a grant that names ${what} is no answer, and the claim is sent again`, async () => {
    const { forkex, keys, of, work } = client(({ path }, nth) => (path === "claim" ? (nth === 2 ? wrong : granted(Math.min(nth, 2))) : path === "settle" ? recorded : confirmed));
    await work("msg-1");
    await work("msg-2");
    assert.deepEqual(keys, ["e#1", "e#2"]);
    assert.equal(of("claim").length, 3);
    assert.equal(of("claim")[1].nonce, of("claim")[2].nonce, "it is still the same claim");
    await forkex.close();
    assert.deepEqual(of("settle").map(({ epoch, seq, response }) => [epoch, seq, response]), [["e", 1, "msg-1"], ["e", 2, "msg-2"]]);
  });
}

test("N6: a grant that names an operation that is open is no answer, and that operation stays open and known", async () => {
  let mended = false;
  const { forkex, problems, keys, of, work } = client(({ path, body }) => {
    const number = [...new Set(of("claim").map(({ nonce }) => nonce))].indexOf(body.nonce) + 1;
    return path === "claim" ? granted(mended ? number : Math.min(number, 2)) : path === "settle" ? recorded : confirmed;
  });
  await work("msg-1");
  let end = (_: string): void => {};
  const open = forkex.operation("chat", ({ key }) => { keys.push(key && operationOf(key)); return new Promise<string>((resolve) => { end = resolve; }); }, { responseId: (id) => id });
  // Beside it another one asks, and is always given the same number.
  const beside = work("msg-3");
  await beside;
  assert.deepEqual([...keys].sort(), ["e#1", "e#2", undefined], "it ran without a key");
  assert.ok(problems.length >= 1);
  await forkex.operation("chat", async () => "msg-4", { responseId: (id) => id });
  assert.ok(of("claim").at(-1).open.includes("e#2"), "the ledger is still told of it");
  end("msg-2");
  await open;
  mended = true;
  await forkex.close();
  assert.deepEqual(of("settle").filter(({ seq }) => seq === 2).map(({ response }) => response), ["msg-2"], "nobody else settled it");
  assert.ok(!of("present").at(-1).open.includes("e#2"), "and it is closed as settled");
});

// N9

for (const status of [502, 503, 504]) {
  test(`N9: a ${status} is no answer to a claim, whatever its body says, and the claim is sent again`, async () => {
    const { forkex, keys, of, work, problems } = client(({ path }, nth) => (path === "claim" ? (nth === 1 ? { ...granted(7, "other"), status } : granted(1)) : path === "settle" ? recorded : confirmed));
    await work("msg-1");
    await forkex.close();
    assert.deepEqual(keys, ["e#1"]);
    assert.equal(of("claim").length, 2);
    assert.equal(new Set(of("claim").map(({ nonce }) => nonce)).size, 1, "it is still the same claim");
    assert.deepEqual(problems, []);
  });

  test(`N9: a ${status} is no answer to a settlement, and it is sent again`, async () => {
    const { forkex, of, work, problems } = client(({ path }, nth) => (path === "claim" ? granted(1) : path === "settle" ? (nth === 1 ? { ...recorded, status } : recorded) : confirmed));
    await work("msg-1");
    await forkex.close();
    assert.deepEqual(of("settle").map(({ epoch, seq, response }) => [epoch, seq, response]), [["e", 1, "msg-1"], ["e", 1, "msg-1"]]);
    assert.deepEqual(problems, []);
  });

  test(`N9, N4: a claim that only got ${status}s is one that got no answer, so the close asks again`, async () => {
    let back = false;
    const { forkex, keys, of, work } = client(({ path }, nth) => (path === "claim" ? (nth === 1 ? granted(1) : back ? granted(2) : { status, text: "" }) : path === "settle" ? recorded : confirmed));
    await work("msg-1");
    await work("msg-2");
    assert.deepEqual(keys, ["e#1", undefined]);
    const before = of("claim").length;
    back = true;
    await forkex.close();
    assert.equal(of("claim").length, before + 1);
    assert.equal(of("claim").at(-1).nonce, of("claim")[1].nonce);
  });
}

for (const number of ["9007199254740992", "9007199254740993", "1e400"]) {
  for (const [what, text] of [
    ["a grant's number", `{"granted":{"epoch":"e","seq":${number}}}`],
    ["the point of a fork", `{"forked":{"epoch":"f","parent":"e","at":${number}}}`],
    ["the entry of a journal", `{"granted":{"epoch":"e","seq":2},"at":{"journal":"a-journal","n":${number}}}`],
  ] as const) {
    test(`N9: ${what} of ${number} makes an answer invalid, and the claim is sent again`, async () => {
      const { forkex, keys, of, work } = client(({ path }, nth) => (path === "claim" ? (nth === 2 ? { status: 200, text } : granted(Math.min(nth, 2))) : path === "settle" ? recorded : confirmed));
      await work("msg-1");
      await work("msg-2");
      await forkex.close();
      assert.deepEqual(keys, ["e#1", "e#2"]);
      assert.equal(of("claim").length, 3);
      assert.equal(of("claim")[1].nonce, of("claim")[2].nonce, "it is still the same claim");
      assert.equal(of("claim")[2].epoch, "e");
      assert.ok(!Object.values(of("present").at(-1).seen ?? {}).some((n) => !Number.isSafeInteger(n)), "nothing of it is passed on");
    });
  }
}

test("N9: at most 10,000 claims without an answer are kept, and what is beyond that is still told as missed", { timeout: 120_000 }, async () => {
  const kept = 10_000, beyond = 50, asked = new Set<string>();
  let back = false, first = true, number = 1, missed = 0, drawnHere = 0;
  const numbers = new Map<string, number>();
  const forkex = new Forkex({ url: "", run: "r", onProblem: () => {} }, {
    send: async (path, text) => {
      const body = JSON.parse(text);
      if (back) missed = Math.max(missed, body.missed ?? 0);
      if (path.endsWith("/settle")) return recorded;
      if (path.endsWith("/present")) return confirmed;
      if (!first && !back) throw new Error("no answer");
      if (back) asked.add(body.nonce);
      first = false;
      if (!numbers.has(body.nonce)) numbers.set(body.nonce, number++);
      return granted(numbers.get(body.nonce)!);
    },
    random: () => `random-value-${++drawnHere}`,
    wait: (_, idle) => (idle ? new Promise(() => {}) : tick()),
  });
  for (let n = 0; n <= kept + beyond; n++) await forkex.operation("chat", async () => `msg-${n}`, { responseId: (id) => id });
  back = true;
  await forkex.close();
  assert.ok(asked.size <= kept, `${asked.size} were asked for again`);
  assert.ok(asked.size > 0, "control: some were asked for again");
  assert.ok(missed >= beyond, `the ledger was told of ${missed} that were missed`);
});

// N7 and N8, with the client's own way of sending, against servers on this machine

const servers: Server[] = [];
after(() => { for (const server of servers) { server.closeAllConnections(); server.close(); } });
async function served(handle: (path: string, response: Parameters<RequestListener>[1], nth: number) => void): Promise<{ url: string; asked: string[] }> {
  const asked: string[] = [], server = createServer((request, response) => {
    request.resume().on("end", () => {
      const path = request.url!.slice(request.url!.lastIndexOf("/") + 1);
      asked.push(path);
      handle(path, response, asked.filter((one) => one === path).length);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}
const answer = (response: Parameters<RequestListener>[1], body: unknown, status = 200): void => void response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
const rightly = (path: string): object => (path === "claim" ? { granted: { epoch: "e", seq: 1 } } : path === "settle" ? { settled: "recorded" } : { epoch: "e" });
/** One operation of a client that sends for real, and what it ran under. */
async function operation(url: string): Promise<{ key: string | undefined; problems: unknown[]; forkex: Forkex }> {
  const problems: unknown[] = [], forkex = new Forkex({ url, run: "r", onProblem: (error) => { problems.push(error); } });
  let key: string | undefined, runs = 0;
  assert.equal(await forkex.operation("chat", async (one) => { runs++; key = one.key; return "msg-1"; }, { responseId: (id) => id }), "msg-1");
  assert.equal(runs, 1);
  return { key, problems, forkex };
}

for (const status of [301, 302, 303, 307, 308]) {
  test(`N7: a ${status} is a refusal, and nobody is asked at the address it gives`, { timeout: 30_000 }, async () => {
    const elsewhere = await served((_, response) => answer(response, { granted: { epoch: "elsewhere", seq: 1 }, settled: "recorded", epoch: "elsewhere" }));
    const { url, asked } = await served((path, response) => response.writeHead(status, { location: `${elsewhere.url}/forkex/${path}` }).end());
    const { key, problems, forkex } = await operation(url);
    assert.equal(key, undefined);
    assert.ok(problems.length >= 1);
    await forkex.close({ within: 1_000 });
    assert.deepEqual(elsewhere.asked, []);
    assert.ok(asked.includes("present"), "control: the close was sent here");
  });
}

for (const [what, handle] of Object.entries<(url: () => string, response: Parameters<RequestListener>[1], nth: number) => void>({
  "always redirected back here": (url, response) => response.writeHead(307, { location: `${url()}/forkex/claim` }).end(),
  "told of a new fork each time": (_, response, nth) => answer(response, { forked: { epoch: `epoch-${nth}`, parent: "e", at: 0 } }),
  "answered with a 500": (_, response) => answer(response, { error: "broken" }, 500),
  "told of a fork, redirected and dropped in turn": (url, response, nth) => (nth % 3 === 0 ? response.destroy() : nth % 3 === 1 ? answer(response, { forked: { epoch: `epoch-${nth}`, parent: "e", at: 0 } }) : response.writeHead(307, { location: `${url()}/forkex/claim` }).end()),
})) {
  test(`N7: a claim that is ${what} reaches the server at most 8 times`, { timeout: 30_000 }, async () => {
    let own = "";
    const { url, asked } = await served((path, response, nth) => (path === "claim" ? handle(() => own, response, nth) : answer(response, rightly(path))));
    own = url;
    const { key } = await operation(url);
    assert.equal(key, undefined);
    assert.ok(asked.length >= 1 && asked.length <= 8, `it was asked ${asked.length} times`);
  });
}

for (const what of ["claim", "settle"]) for (const status of [400, 403, 409]) {
  test(`N8: a ${status} is final for a ${what}, though its body breaks off`, { timeout: 30_000 }, async () => {
    const { url, asked } = await served((path, response) => {
      if (path !== what) return answer(response, rightly(path));
      response.writeHead(status, { "content-type": "application/json", "content-length": 1_000 }).write('{"error":');
      setTimeout(() => response.destroy(), 20);
    });
    const { key, problems } = await operation(url);
    // A settlement may go out behind the operation, and a second one would follow a pause.
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(asked.filter((path) => path === what).length, 1);
    assert.equal(key && operationOf(key), what === "claim" ? undefined : "e#1");
    assert.ok(problems.length >= 1);
  });
}

/** Valid JSON, and larger than any answer a ledger gives. */
const large = 24 * 1024 * 1024;
for (const what of ["claim", "settle", "present"]) {
  test(`N8: a ${what} is not answered by a body of 24 MiB, though it begins as the right answer does`, { timeout: 60_000 }, async () => {
    let small = false;
    const { url, asked } = await served((path, response) => {
      if (path !== what || small) return answer(response, rightly(path));
      response.on("error", () => {}).writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rightly(path)) + " ".repeat(large));
    });
    const { key, problems, forkex } = await operation(url);
    if (what === "claim") assert.equal(key, undefined, "the grant was believed");
    if (what === "settle") {
      small = true;
      const before = asked.filter((path) => path === "settle").length;
      await forkex.close();
      assert.ok(asked.filter((path) => path === "settle").length > before, "the settlement is sent again, since nobody confirmed it");
    }
    if (what === "present") await forkex.close({ within: 300 });
    assert.ok(problems.length >= 1, "it is told to onProblem");
  });
}
