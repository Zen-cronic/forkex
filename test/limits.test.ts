// D9 to D16, D22 to D24, E5, F3 and F7: what the service and the ledger must refuse, what they must not call VERIFIED, and repair's odd inputs.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ForkTallie } from "../src/client/index.ts";
import { Ledger, LedgerError, schema, TooMuch, type ClaimRequest, type Expected, type Report } from "../src/core/ledger.ts";
import type { Delivery, OtlpSpan, OtlpTraces } from "../src/core/otlp.ts";
import { repair } from "../src/core/repair.ts";
import { serve } from "../src/service/server.ts";
import { neverCopied } from "./memory-of.ts";

let drawn = 0;
const nonce = (): string => `nonce-of-this-test-${++drawn}`;
interface Memory { epoch: string | null; last: number }
interface At { epoch: string; seq: number }
const fresh = (): Memory => ({ epoch: null, last: 0 });
const first = (run: string): ClaimRequest => ({ run, epoch: null, last: 0, nonce: nonce(), name: "chat", input: "h", missed: 0, open: [] });

const claim = (ledger: Ledger, machine: string, memory: Memory, run = "r"): At => {
  for (;;) {
    const answer = ledger.claim(machine, { ...first(run), ...memory });
    if ("forked" in answer) Object.assign(memory, { epoch: answer.forked.epoch, last: 0 });
    else {
      Object.assign(memory, { epoch: answer.granted.epoch, last: answer.granted.seq });
      return answer.granted;
    }
  }
};
const settle = (ledger: Ledger, machine: string, at: At, response: string | null, over: { run?: string; nonce?: string; outcome?: "ok" | "error" } = {}): string =>
  ledger.settle(machine, { run: "r", ...at, current: at.epoch, last: at.seq, nonce: nonce(), outcome: "ok", response, ...over }).settled;
/** Declares each machine, the first as the source of the others, closes each, and reports. */
const finish = (ledger: Ledger, memories: Record<string, Memory>, run = "r"): Report => {
  const [source, ...others] = Object.keys(memories);
  // Declared once: the same facts must be given again.
  if (ledger.sources(run).size === 0 || ledger.report(run).problems.some(({ kind }) => kind === "undeclared")) {
    const at = Date.now();
    ledger.expect(run, [{ machine: source!, from: null }, ...others.map((machine) => ({ machine, from: source!, at }))]);
  }
  for (const [machine, memory] of Object.entries(memories)) ledger.present(machine, { run, ...memory, nonce: nonce(), ...neverCopied, missed: 0, open: [] });
  return ledger.report(run);
};
const kinds = ({ problems }: Report): string[] => problems.map(({ kind }) => kind);
const name = ({ epoch, seq }: At): string => `${epoch}#${seq}`;

// The service, with every machine at a loopback address of its own and the host at 127.0.0.1, as on a worker.

interface Caller { id: string; labels?: Readonly<Record<string, string>> }
const start = serve as unknown as (ledger: Ledger, options: { whoIs: (address: string) => Promise<Caller | undefined>; isHost: (address: string) => boolean }) => Server;
const open: Server[] = [];
after(() => { for (const server of open) server.close(); });

const host = "127.0.0.1";
async function served(ledger: Ledger, whoIs: (address: string) => Caller | undefined = () => undefined, isHost = (address: string): boolean => address === host) {
  const server = start(ledger, { whoIs: async (address) => whoIs(address), isHost });
  open.push(server);
  await new Promise<void>((resolve) => server.listen(0, host, resolve));
  const { port } = server.address() as AddressInfo;
  const send = (from: string, path: string, body?: unknown): Promise<{ status: number; text: string }> => new Promise((resolve, reject) => {
    const sent = request({ host, port, path, method: body === undefined ? "GET" : "POST", localAddress: from, headers: { "content-type": "application/json" }, agent: false, timeout: 5000 }, (answer) => {
      let text = "";
      answer.setEncoding("utf8").on("data", (part: string) => { text += part; }).on("end", () => resolve({ status: answer.statusCode ?? 0, text }));
    });
    sent.on("timeout", () => sent.destroy(new Error(`${path} did not answer`))).on("error", reject).end(body === undefined ? undefined : JSON.stringify(body));
  });
  return { send, url: `http://${host}:${port}` };
}
const otlp = (span: string): OtlpTraces => ({
  resourceSpans: [{ scopeSpans: [{ spans: [{ traceId: "0af7651916cd43dd8448eb211c80319c", spanId: span, name: `call ${span}`, startTimeUnixNano: "1", endTimeUnixNano: "2" }] }] }],
});

// D9

test("D9: healthz answers the service's clock in milliseconds, beside what it answered before", async () => {
  const { send } = await served(new Ledger(":memory:"));
  const before = Date.now();
  const { status, text } = await send(host, "/healthz");
  const said = JSON.parse(text) as { ok: unknown; now: unknown };
  assert.deepEqual([status, said.ok, typeof said.now], [200, true, "number"]);
  assert.ok((said.now as number) >= before && (said.now as number) <= Date.now());
});

// D10

const delivered = async () => {
  const ledger = new Ledger(":memory:");
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: 1 }, { machine: "quiet", from: "a", at: 1 }]);
  ledger.expect("other", [{ machine: "z", from: null }]);
  for (const [machine, span] of [["a", "000000000000000a"], ["b", "000000000000000b"], ["z", "000000000000000c"]] as const) ledger.deliver(machine, JSON.stringify(otlp(span)));
  return served(ledger);
};

test("D10: deliveries of a run are those of its declared machines", async () => {
  const { send } = await delivered();
  const { status, text } = await send(host, "/forktallie/deliveries?run=r");
  assert.equal(status, 200);
  assert.deepEqual((JSON.parse(text) as Delivery[]).map(({ machine }) => machine).sort(), ["a", "b"]);
});

test("D10: traces of a run are those of its declared machines", async () => {
  const { send } = await delivered();
  const { status, text } = await send(host, "/forktallie/traces?run=r");
  assert.equal(status, 200);
  const names = (JSON.parse(text) as OtlpTraces).resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans.map((span) => span.name)));
  assert.deepEqual(names.sort(), ["call 000000000000000a", "call 000000000000000b"]);
});

for (const route of ["traces", "deliveries"]) {
  test(`D10: ${route} without a machine or a run that declares one is a 400`, async () => {
    const { send } = await delivered();
    for (const query of ["", "?run=", "?run=nobody-declared"]) assert.equal((await send(host, `/forktallie/${route}${query}`)).status, 400, `${route}${query}`);
  });

  test(`D10 (derived): ${route} with a machine named answers that machine only`, async () => {
    const { send } = await delivered();
    const { status, text } = await send(host, `/forktallie/${route}?run=r&machine=a`);
    assert.equal(status, 200);
    assert.ok(text.includes("000000000000000a") && !text.includes("000000000000000b"));
  });
}

// D11

const callers: Record<string, Caller> = {
  "127.0.0.2": { id: "labelled", labels: { "forktallie.run": "mine", team: "review" } },
  "127.0.0.3": { id: "unlabelled" },
  "127.0.0.4": { id: "otherwise-labelled", labels: { team: "review" } },
};

test("D11: a machine labelled for one run may not write into another, and nothing changes", async () => {
  const ledger = new Ledger(":memory:");
  const { send } = await served(ledger, (address) => callers[address]);
  settle(ledger, "labelled", claim(ledger, "labelled", fresh(), "mine"), "msg-1", { run: "mine" });
  const theirs = fresh();
  const at = claim(ledger, "victim", theirs, "theirs");
  ledger.expect("theirs", [{ machine: "victim", from: null }]);
  const reports = (): Report[] => ["mine", "theirs", "new"].map((run) => ledger.report(run));
  const before = reports();
  for (const [path, body] of [
    ["claim", first("theirs")],
    ["claim", first("new")],
    ["claim", { ...first("theirs"), ...theirs }],
    ["settle", { run: "theirs", ...at, current: at.epoch, last: at.seq, nonce: nonce(), outcome: "ok", response: "forged" }],
    ["present", { run: "theirs", ...theirs, nonce: nonce(), ...neverCopied, missed: 1, open: [] }],
    ["present", { run: "new", ...fresh(), nonce: nonce(), ...neverCopied, missed: 0, open: [] }],
  ] as const) {
    assert.equal((await send("127.0.0.2", `/forktallie/${path}`, body)).status, 403, `${path} into ${body.run}`);
  }
  assert.deepEqual(reports(), before);
});

for (const [address, run, what] of [["127.0.0.2", "mine", "labelled for the run"], ["127.0.0.3", "any", "without labels"], ["127.0.0.4", "any", "with other labels only"]] as const) {
  test(`D11: a machine ${what} is served`, async () => {
    const ledger = new Ledger(":memory:");
    const { send } = await served(ledger, (from) => callers[from]);
    const claimed = await send(address, "/forktallie/claim", first(run));
    assert.equal(claimed.status, 200);
    const { granted } = JSON.parse(claimed.text) as { granted: At };
    const { epoch, seq: last } = granted;
    assert.equal((await send(address, "/forktallie/settle", { run, ...granted, current: epoch, last, nonce: nonce(), outcome: "ok", response: "msg-1" })).status, 200);
    assert.equal((await send(address, "/forktallie/present", { run, epoch, last, nonce: nonce(), ...neverCopied, missed: 0, open: [] })).status, 200);
    const { id } = callers[address]!;
    ledger.expect(run, [{ machine: id, from: null }]);
    const report = ledger.report(run);
    assert.deepEqual([report.verdict, report.count, report.operations[0]!.machine], ["VERIFIED", 1, id]);
  });
}

test("D11: OTLP deliveries do not depend on the label", async () => {
  const { send } = await served(new Ledger(":memory:"), (address) => callers[address]);
  for (const [address, { id }] of Object.entries(callers)) {
    assert.equal((await send(address, "/v1/traces", otlp("000000000000000a"))).status, 200, id);
    const { status, text } = await send(host, `/forktallie/deliveries?machine=${id}`);
    assert.deepEqual([status, (JSON.parse(text) as Delivery[]).map(({ machine }) => machine)], [200, [id]]);
  }
});

test("D11 (derived): a caller the worker does not know still gets nothing", async () => {
  const { send } = await served(new Ledger(":memory:"), (address) => callers[address]);
  assert.equal((await send("127.0.0.9", "/forktallie/claim", first("mine"))).status, 403);
});

// D12

const facts: Expected[] = [{ machine: "a", from: null }, { machine: "b", from: "a", at: 1000 }];

test("D12: the same declaration again answers 200, whole or in part", async () => {
  const ledger = new Ledger(":memory:");
  const { send } = await served(ledger);
  for (const again of [facts, facts, [facts[1]], [...facts, { machine: "c", from: "b", at: 2000 }]]) {
    assert.equal((await send(host, "/forktallie/expect?run=r", again)).status, 200);
  }
  assert.equal(ledger.sources("r").get("c"), "b", "what is new beside it is kept");
});

for (const [what, changed] of [
  ["another time", { machine: "b", from: "a", at: 1001 }],
  ["another source", { machine: "b", from: "c", at: 1000 }],
  ["no source", { machine: "b", from: null }],
  ["a source it had not", { machine: "a", from: "b", at: 1000 }],
] as const) {
  test(`D12: a machine declared again with ${what} is a 400 that names it, and changes nothing`, async () => {
    const ledger = new Ledger(":memory:");
    const { send } = await served(ledger);
    const expect = (body: unknown) => send(host, "/forktallie/expect?run=r", body);
    assert.equal((await expect(facts)).status, 200);
    const state = () => [ledger.report("r"), [...ledger.sources("r")]];
    const before = state();
    const newcomer = { machine: "newcomer", from: "a", at: 5 };
    for (const body of [[newcomer, changed], [changed, newcomer]]) {
      const { status, text } = await expect(body);
      assert.equal(status, 400);
      assert.match((JSON.parse(text) as { error: string }).error, new RegExp(`\\b${changed.machine}\\b`));
      assert.deepEqual(state(), before);
    }
    assert.equal((await expect(facts)).status, 200, "the first facts still stand");
    assert.equal((await expect([{ ...newcomer, at: 6 }])).status, 200, "the newcomer was not kept");
  });
}

test("D12 (derived): one machine may be declared differently in two runs", async () => {
  const { send } = await served(new Ledger(":memory:"));
  assert.equal((await send(host, "/forktallie/expect?run=r", facts)).status, 200);
  assert.equal((await send(host, "/forktallie/expect?run=s", [{ machine: "b", from: null }])).status, 200);
});

// D13

/** The run is not verified, and a `repeated` problem names both operations. */
const assertRepeated = (report: Report, one: At, other: At): void => {
  assert.equal(report.verdict, "UNVERIFIED");
  const repeated = report.problems.filter(({ kind }) => (kind as string) === "repeated");
  assert.ok(repeated.some(({ detail }) => detail.includes(name(one)) && detail.includes(name(other))), `a repeated problem names both; kinds: ${kinds(report).join()}`);
};

test("D13: two operations of one machine with one response id are not verified", () => {
  const ledger = new Ledger(":memory:");
  const a = fresh();
  const one = claim(ledger, "a", a);
  settle(ledger, "a", one, "msg-1");
  const two = claim(ledger, "a", a);
  settle(ledger, "a", two, "msg-1");
  assertRepeated(finish(ledger, { a }), one, two);
});

for (const order of ["source first", "fork first"]) {
  test(`D13: new operations of a source and its fork with one response id are not verified, ${order}`, () => {
    const ledger = new Ledger(":memory:");
    const a = fresh();
    settle(ledger, "a", claim(ledger, "a", a), "msg-1");
    const b = { ...a };
    const memories: [string, Memory][] = [["a", a], ["b", b]];
    const ats = (order === "source first" ? memories : memories.reverse()).map(([machine, memory]) => {
      const at = claim(ledger, machine, memory);
      settle(ledger, machine, at, "msg-2");
      return at;
    });
    assertRepeated(finish(ledger, { a, b }), ats[0]!, ats[1]!);
  });

  test(`D13: an operation and a fork's copy of it are one operation, ${order}`, () => {
    const ledger = new Ledger(":memory:");
    const a = fresh();
    const at = claim(ledger, "a", a);
    for (const machine of order === "source first" ? ["a", "b"] : ["b", "a"]) settle(ledger, machine, at, "msg-1");
    const report = finish(ledger, { a, b: { ...a } });
    assert.deepEqual([report.verdict, report.count, kinds(report)], ["VERIFIED", 1, []]);
  });
}

test("D13 (derived): a fork's own answer to an inherited operation, given again to its next one, is not verified", () => {
  const ledger = new Ledger(":memory:");
  const a = fresh();
  const at = claim(ledger, "a", a);
  const b = { ...a };
  settle(ledger, "a", at, "msg-1");
  settle(ledger, "b", at, "msg-2");
  settle(ledger, "b", claim(ledger, "b", b), "msg-2");
  const report = finish(ledger, { a, b });
  assert.equal(report.verdict, "UNVERIFIED");
  assert.ok(kinds(report).includes("repeated"));
});

test("D13 (derived): operations without a response id, and one id in two runs, are not repeats", () => {
  const ledger = new Ledger(":memory:");
  const a = fresh();
  for (const response of [null, null, "msg-1"]) settle(ledger, "a", claim(ledger, "a", a), response);
  const report = finish(ledger, { a });
  assert.deepEqual([report.verdict, report.count], ["VERIFIED", 3]);
  const s = fresh();
  settle(ledger, "a", claim(ledger, "a", s, "s"), "msg-1", { run: "s" });
  assert.deepEqual([finish(ledger, { a: s }, "s").verdict, ledger.report("r").verdict], ["VERIFIED", "VERIFIED"]);
});

// D14

const draw = "the-same-first-draw";
for (const order of ["owner first", "fork first"]) {
  const inOrder = (owner: () => void, ...forks: (() => void)[]): (() => void)[] => (order === "owner first" ? [owner, ...forks] : [...forks, owner]);

  for (const [what, response] of [["with a response", "msg-1"], ["without a response", null]] as const) {
    test(`D14: a fork's settlement with the owner's nonce and no response is uncertain; owner ${what}, ${order}`, () => {
      const ledger = new Ledger(":memory:");
      const a = fresh();
      const at = claim(ledger, "a", a);
      const steps = inOrder(() => settle(ledger, "a", at, response, { nonce: draw }), () => settle(ledger, "b", at, null, { nonce: draw }));
      for (const step of steps) step();
      const report = finish(ledger, { a, b: { ...a } });
      assert.equal(report.verdict, "UNVERIFIED");
      assert.deepEqual([...new Set(kinds(report))], ["uncertain"]);
      // The same messages sent again settle nothing.
      for (const step of steps) step();
      const again = ledger.report("r");
      assert.equal(again.verdict, "UNVERIFIED");
      assert.ok(kinds(again).includes("uncertain"));
    });
  }

  test(`D14: two settlements without a response are uncertain under different nonces too, ${order}`, () => {
    const ledger = new Ledger(":memory:");
    const a = fresh();
    const at = claim(ledger, "a", a);
    for (const step of inOrder(() => settle(ledger, "a", at, null), () => settle(ledger, "b", at, null))) step();
    const report = finish(ledger, { a, b: { ...a } });
    assert.equal(report.verdict, "UNVERIFIED");
    assert.deepEqual([...new Set(kinds(report))], ["uncertain"]);
  });

  test(`D14 (derived): a fork's failed settlement with the owner's nonce is uncertain, ${order}`, () => {
    const ledger = new Ledger(":memory:");
    const a = fresh();
    const at = claim(ledger, "a", a);
    for (const step of inOrder(() => settle(ledger, "a", at, "msg-1", { nonce: draw }), () => settle(ledger, "b", at, null, { nonce: draw, outcome: "error" }))) step();
    const report = finish(ledger, { a, b: { ...a } });
    assert.equal(report.verdict, "UNVERIFIED");
    assert.ok(kinds(report).includes("uncertain"));
  });

  test(`D14 (derived): two forks that draw one nonce and give no response are uncertain, ${order}`, () => {
    const ledger = new Ledger(":memory:");
    const a = fresh();
    const at = claim(ledger, "a", a);
    const forks = ["b", "c"].map((machine) => () => settle(ledger, machine, at, null, { nonce: draw }));
    for (const step of inOrder(() => settle(ledger, "a", at, "msg-1"), ...forks)) step();
    const report = finish(ledger, { a, b: { ...a }, c: { ...a } });
    assert.equal(report.verdict, "UNVERIFIED");
    assert.ok(kinds(report).includes("uncertain"));
  });

  test(`D14 (derived): one nonce with two responses is never VERIFIED as one operation, ${order}`, () => {
    const ledger = new Ledger(":memory:");
    const a = fresh();
    const at = claim(ledger, "a", a);
    for (const step of inOrder(() => settle(ledger, "a", at, "msg-1", { nonce: draw }), () => settle(ledger, "b", at, "msg-2", { nonce: draw }))) step();
    const { verdict, count } = finish(ledger, { a, b: { ...a } });
    assert.ok(verdict === "UNVERIFIED" || count === 2, `${verdict} with ${count}`);
  });
}

for (const response of ["msg-1", null]) {
  test(`D14: the owner's own repeat is harmless, ${response === null ? "without" : "with"} a response`, () => {
    const ledger = new Ledger(":memory:");
    const a = fresh();
    const at = claim(ledger, "a", a);
    for (let n = 0; n < 3; n++) settle(ledger, "a", at, response, { nonce: draw });
    const report = finish(ledger, { a });
    assert.deepEqual([report.verdict, report.count, kinds(report)], ["VERIFIED", 1, []]);
  });
}

// D15

const Limited = Ledger as unknown as new (path: string, now: () => number, limits: { epochs?: number; problems?: number }) => Ledger;

test("D15: the epoch limit counts one machine's epochs in all runs, and refuses only the claim that would make one more", () => {
  const ledger = new Limited(":memory:", Date.now, { epochs: 3 });
  const memory = fresh();
  claim(ledger, "a", memory, "r1");
  ledger.claim("a", first("r2"));
  const third = first("r3");
  const granted = ledger.claim("a", third);
  assert.throws(() => ledger.claim("a", first("r4")), LedgerError);
  assert.deepEqual(ledger.report("r4").epochs, [], "the refused claim leaves nothing");
  assert.equal(claim(ledger, "a", memory, "r1").seq, 2, "an epoch it has goes on");
  assert.deepEqual(ledger.claim("a", third), granted, "a claim sent again is answered as before");
  assert.ok("granted" in ledger.claim("b", first("r4")), "another machine has its own limit");
});

test("D15: a fork's new epoch counts too", () => {
  const ledger = new Limited(":memory:", Date.now, { epochs: 1 });
  const a = fresh();
  settle(ledger, "a", claim(ledger, "a", a), "msg-1");
  ledger.claim("b", first("elsewhere"));
  assert.throws(() => claim(ledger, "b", { ...a }), LedgerError);
  assert.deepEqual(ledger.report("r").epochs.map(({ machine }) => machine), ["a"]);
});

test("D15: without a limit given, a machine has 1,000 epochs", () => {
  const ledger = new Ledger(":memory:");
  for (let n = 0; n < 1000; n++) ledger.claim("a", first(`r${n}`));
  assert.throws(() => ledger.claim("a", first("one-more")), LedgerError);
});

test("D15: over the limit the service answers 400, and the client runs the work once, uncounted", async () => {
  const ledger = new Limited(":memory:", Date.now, { epochs: 1 });
  // The client calls from 127.0.0.1, so in this service that address is a machine.
  const { send, url } = await served(ledger, () => ({ id: "a" }), () => false);
  ledger.claim("a", first("elsewhere"));
  assert.equal((await send(host, "/forktallie/claim", first("r"))).status, 400);
  const problems: unknown[] = [];
  const forktallie = new ForkTallie({ url, run: "r", onProblem: (error) => problems.push(error) });
  let ran = 0;
  assert.equal(await forktallie.operation("chat", async () => `msg-${++ran}`, { responseId: (id) => id }), "msg-1");
  assert.deepEqual([ran, problems.length], [1, 1]);
  await forktallie.close();
  ledger.expect("r", [{ machine: "a", from: null }]);
  assert.deepEqual([ledger.report("r").verdict, ledger.report("r").count], ["UNVERIFIED", 0]);
});

// E5

const Small = Ledger as unknown as new (path: string, now: () => number, limits: { operations: number }) => Ledger;
/** A source with two calls in flight at the capture, and its fork, which has settled one call of its own. Two operations fill an epoch. */
const nearlyFull = () => {
  const ledger = new Small(":memory:", Date.now, { operations: 2 });
  const a = fresh();
  const inherited = [claim(ledger, "a", a), claim(ledger, "a", a)] as const;
  const b = { ...a };
  inherited.forEach((at, index) => settle(ledger, "a", at, `msg-a-${index}`));
  settle(ledger, "b", claim(ledger, "b", b), "msg-b-own");
  const settlement = (index: 0 | 1, response = `msg-b-${index}`) =>
    ({ run: "r", ...inherited[index], current: b.epoch!, last: b.last, nonce: nonce(), outcome: "ok" as const, response });
  const held = (): number => ledger.report("r").operations.filter(({ epoch }) => epoch === b.epoch).length;
  return { ledger, a, b, inherited, settlement, held };
};

test("E5: the operation limit, when given, holds for claims", () => {
  const { ledger, a } = nearlyFull();
  assert.throws(() => claim(ledger, "a", a), LedgerError);
});

test("E5: a fork's own answer to an inherited call is refused once its epoch is full, and only the refusal is kept", () => {
  const { ledger, settlement, held } = nearlyFull();
  const separate = settlement(0);
  assert.equal(ledger.settle("b", separate).settled, "separate", "control: the first fits");
  assert.equal(held(), 2);
  const before = ledger.report("r");
  assert.throws(() => ledger.settle("b", settlement(1)), LedgerError);
  const refused = ledger.report("r");
  assert.deepEqual([refused.operations, refused.count, refused.epochs], [before.operations, before.count, before.epochs], "no operation is kept");
  assert.deepEqual(kinds(refused).sort(), [...kinds(before), "missed"].sort(), "the refusal is the one new problem");
  assert.equal(ledger.settle("b", separate).settled, "copy", "the one that fits can be sent again");
  assert.deepEqual(ledger.report("r"), refused, "and that adds nothing");
});

test("E5 (derived): a full epoch does not stop a fork from settling its copy of an inherited call", () => {
  const { ledger, settlement, held } = nearlyFull();
  ledger.settle("b", settlement(0));
  assert.equal(ledger.settle("b", settlement(1, "msg-a-1")).settled, "copy");
  assert.equal(held(), 2);
});

test("E5: over the limit the service answers 400, and the run is not VERIFIED once every machine has closed", async () => {
  const { ledger, a, b, inherited, settlement, held } = nearlyFull();
  const { send } = await served(ledger, (address) => (address === "127.0.0.2" ? { id: "a" } : address === "127.0.0.3" ? { id: "b" } : undefined));
  assert.equal((await send("127.0.0.3", "/forktallie/settle", settlement(0))).status, 200);
  assert.equal((await send("127.0.0.3", "/forktallie/settle", settlement(1))).status, 400);
  assert.equal(held(), 2);
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: Date.now() }]);
  assert.equal((await send("127.0.0.2", "/forktallie/present", { run: "r", ...a, nonce: nonce(), ...neverCopied, missed: 0, open: [] })).status, 200);
  // As the client does with a settlement that was refused, the fork tells it as open.
  assert.equal((await send("127.0.0.3", "/forktallie/present", { run: "r", ...b, nonce: nonce(), ...neverCopied, missed: 0, open: [name(inherited[1])] })).status, 200);
  assert.equal(ledger.report("r").verdict, "UNVERIFIED");
});

test("E5: without a limit given, a fork's epoch holds 100,000 operations, inherited ones included", () => {
  const ledger = new Ledger(":memory:");
  const a = fresh();
  const at = claim(ledger, "a", a);
  const b = { ...a };
  for (let n = 0; n < 100_000; n++) claim(ledger, "b", b);
  assert.throws(() => claim(ledger, "b", { ...b }), LedgerError, "control: the epoch is full");
  // The answer is compared, not the report, so that a failure prints a line and not 100,000.
  assert.throws(() => ledger.settle("b", { run: "r", ...at, current: b.epoch!, last: b.last, nonce: nonce(), outcome: "ok", response: "msg-b" }), LedgerError);
});

/** Operations of machine a that are each settled twice, with two results: one conflict each. */
const conflicts = (ledger: Ledger, memory: Memory, count: number, run = "r"): void => {
  for (let n = 0; n < count; n++) {
    const at = claim(ledger, "a", memory, run);
    const same = nonce();
    settle(ledger, "a", at, `msg-${same}`, { run, nonce: same });
    settle(ledger, "a", at, `msg-${same}-again`, { run, nonce: same });
  }
};

for (const [what, limits, most] of [["3 when given", { problems: 3 }, 3], ["1,000 by default", {}, 1000]] as const) {
  test(`D15: a run keeps its first problems, then one that says there are more: ${what}`, () => {
    const ledger = new Limited(":memory:", Date.now, limits);
    const a = fresh();
    conflicts(ledger, a, most);
    // Counted rather than compared whole, so that a failure prints a line and not a thousand.
    const seen = (report: Report) => [kinds(report).filter((kind) => kind === "conflict").length, kinds(report).filter((kind) => kind === "more").length, report.problems.length];
    assert.deepEqual(seen(finish(ledger, { a })), [most, 0, most], "at the limit nothing is left out");
    conflicts(ledger, a, 1);
    const over = finish(ledger, { a });
    assert.deepEqual(seen(over), [most, 1, most + 1]);
    assert.equal(kinds(over).at(-1), "more");
    conflicts(ledger, a, 5);
    const later = finish(ledger, { a });
    assert.ok(JSON.stringify(later.problems) === JSON.stringify(over.problems), "nothing further is stored");
    assert.equal(later.verdict, "UNVERIFIED");
  });
}

test("D15 (derived): one run's problems do not use up another's", () => {
  const ledger = new Limited(":memory:", Date.now, { problems: 2 });
  conflicts(ledger, fresh(), 5);
  const s = fresh();
  conflicts(ledger, s, 1, "s");
  assert.deepEqual(kinds(finish(ledger, { a: s }, "s")), ["conflict"]);
});

// D16

test("D16: the tables of layout 5 are as they were, or the schema number is higher", () => {
  const directory = mkdtempSync(join(tmpdir(), "forktallie-"));
  try {
    const path = join(directory, "ledger.sqlite");
    new Ledger(path).close();
    const db = new DatabaseSync(path);
    const tables = db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name").all().map(({ sql }) => String(sql).replace(/\s+/g, " ")).join("\n");
    const { user_version: written } = db.prepare("PRAGMA user_version").get() as { user_version: number };
    db.close();
    assert.equal(written, schema);
    assert.ok(schema >= 5);
    // The layout as of commit 1715ae7.
    if ((schema as number) === 5) assert.equal(createHash("sha256").update(tables).digest("hex"), "c36366892691380edfa292149d23305a4cddc521dd2f113c2c0b0d2cf4e2d7af");
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("F15, G5: the table layout is still number 7", () => {
  assert.equal(schema, 7);
});

// D22

const close = (ledger: Ledger, machine: string, memory: Memory, over: { run?: string; nonce?: string } = {}): string =>
  ledger.present(machine, { run: "r", ...memory, nonce: nonce(), ...neverCopied, missed: 0, open: [], ...over }).epoch;

for (const [what, named] of [
  ["no epoch", () => fresh()],
  ["an epoch the ledger does not know", () => ({ epoch: "r/unknown", last: 1 })],
  ["the epoch it is in by now", (now: Memory) => now],
] as const) {
  test(`D22: a repeated close that names ${what} gets the first answer, makes no epoch and closes nothing`, () => {
    const ledger = new Ledger(":memory:");
    const a = fresh();
    settle(ledger, "a", claim(ledger, "a", a), "msg-1");
    const b = { ...a };
    const answer = close(ledger, "b", b, { nonce: "the-first-close" });
    // The fork works on, which opens it again.
    settle(ledger, "b", claim(ledger, "b", b), "msg-2");
    ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: Date.now() }]);
    close(ledger, "a", a);
    const before = ledger.report("r");
    assert.ok(kinds(before).includes("unclosed"), "control: the fork is open");
    assert.equal(close(ledger, "b", named(b), { nonce: "the-first-close" }), answer);
    assert.deepEqual(ledger.report("r"), before);
    close(ledger, "b", b);
    assert.ok(!kinds(ledger.report("r")).includes("unclosed"), "a new close still counts");
  });
}

test("D22: a machine may have 10,000 closes kept in all runs together, and the next new one is refused", () => {
  const ledger = new Ledger(":memory:");
  const r = fresh(), s = fresh();
  claim(ledger, "a", r);
  claim(ledger, "a", s, "s");
  const answer = close(ledger, "a", r, { nonce: "the-first-close" });
  for (let n = 1; n < 10_000; n++) close(ledger, "a", n % 2 ? s : r, { run: n % 2 ? "s" : "r" });
  // Opens both runs again, so that a close which is refused and still counts would show.
  claim(ledger, "a", r);
  claim(ledger, "a", s, "s");
  const before = [ledger.report("r"), ledger.report("s")];
  for (const [run, memory] of [["r", r], ["s", s]] as const) assert.throws(() => close(ledger, "a", memory, { run }), LedgerError);
  assert.deepEqual([ledger.report("r"), ledger.report("s")], before);
  assert.equal(close(ledger, "a", r, { nonce: "the-first-close" }), answer, "a repeat is still answered");
  assert.ok(close(ledger, "b", r), "another machine has its own limit");
});

// D23

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");
const wide = (mark: string): string => JSON.stringify({ resourceSpans: [], filler: "\u00e9".repeat(300) + mark });

test("D23: a machine's stored traces are counted in UTF-8 bytes", () => {
  const most = bytes(wide("a")) + bytes(wide("b"));
  for (const [perMachine, fits] of [[most, true], [most - 1, false]] as const) {
    const ledger = new Ledger(":memory:", Date.now, { perMachine, perRead: perMachine });
    ledger.deliver("a", wide("a"));
    if (fits) ledger.deliver("a", wide("b"));
    else assert.throws(() => ledger.deliver("a", wide("b")), LedgerError);
    assert.equal(ledger.deliveries(["a"]).length, fits ? 2 : 1);
  }
});

test("D23: a read is counted in UTF-8 bytes", () => {
  const each = bytes(wide("a"));
  for (const [perRead, fits] of [[each * 2, true], [each * 2 - 1, false]] as const) {
    const ledger = new Ledger(":memory:", Date.now, { perMachine: each, perRead });
    for (const machine of ["a", "b"]) ledger.deliver(machine, wide(machine));
    if (fits) assert.equal(ledger.deliveries(["a", "b"]).length, 2);
    else assert.throws(() => ledger.deliveries(["a", "b"]), TooMuch);
    assert.equal(ledger.deliveries(["a"]).length, 1, "one machine can always be read");
  }
});

test("D23: traces that arrive are counted in UTF-8 bytes", async () => {
  const size = bytes(wide("a"));
  for (const [perMachine, fits] of [[size, true], [size - 1, false]] as const) {
    const ledger = new Ledger(":memory:", Date.now, { perMachine, perRead: perMachine });
    const { send } = await served(ledger, () => ({ id: "a" }), () => false);
    const { status } = await send(host, "/v1/traces", JSON.parse(wide("a")));
    assert.ok(fits ? status === 200 : status >= 400 && status < 500, `${status} for ${size} bytes with a limit of ${perMachine}`);
    assert.equal(ledger.deliveries(["a"]).length, fits ? 1 : 0);
  }
});

// D24

const sentBy = (machine: string, spans: OtlpSpan[], scope: object = {}): Delivery => ({ machine, otlp: { resourceSpans: [{ scopeSpans: [{ ...scope, spans }] }] } });
const spanOf = (traceId: string, spanId: string): OtlpSpan => ({ traceId, spanId, name: "chat", startTimeUnixNano: "1", endTimeUnixNano: "2" });

test("D24: ids that contain a separator are not taken for one another", () => {
  // Whatever stands between a trace id and a span id where the two are joined, one of these should be it.
  for (const separator of ["/", ":", "#", "|", ",", " ", "-", "_", ".", ";", "@", "\0", "\n", "\t", "\u001f", '","', "\\"]) {
    const said = `with ${JSON.stringify(separator)}`;
    const one = spanOf(`a${separator}b`, "c"), other = spanOf("a", `b${separator}c`);
    for (const deliveries of [[sentBy("m1", [one, other])], [sentBy("m1", [one]), sentBy("m2", [other])], [sentBy("m2", [other]), sentBy("m1", [one])]]) {
      const { spans, copies, divergent } = repair(deliveries);
      assert.deepEqual([spans.length, copies, divergent], [2, 0, 0], said);
      const ids = (all: { traceId: string; spanId: string }[]) => all.map(({ traceId, spanId }) => JSON.stringify([traceId, spanId])).sort();
      assert.deepEqual(ids(spans.map(({ span }) => span)), ids([one, other]), `${said}, each keeps its ids`);
    }
  }
});

test("D24: a null scope and an absent one are the same, whichever comes first", () => {
  const span = spanOf("t", "s");
  const withNull = sentBy("m1", [span], { scope: null }), without = sentBy("m2", [span]);
  const result = repair([withNull, without]);
  assert.deepEqual([result.spans.length, result.copies, result.divergent], [1, 1, 0]);
  assert.deepEqual(repair([without, withNull]), result);
});

// F3

test("F3: a refused settlement of a call reported as uncertain takes no problem away, and adds one that says missed", () => {
  const { ledger, a, b, inherited, settlement } = nearlyFull();
  ledger.settle("b", settlement(0));
  ledger.expect("r", [{ machine: "a", from: null }, { machine: "b", from: "a", at: Date.now() }]);
  close(ledger, "a", a);
  ledger.present("b", { run: "r", ...b, nonce: nonce(), ...neverCopied, missed: 0, open: [name(inherited[1])] });
  const before = ledger.report("r");
  assert.deepEqual(kinds(before), ["uncertain"], "control: the call is reported");
  assert.throws(() => ledger.settle("b", settlement(1)), LedgerError);
  const after = ledger.report("r");
  const added = after.problems.filter((problem) => !before.problems.some(({ kind, detail }) => kind === problem.kind && detail === problem.detail));
  assert.deepEqual(before.problems.filter(({ kind, detail }) => !after.problems.some((problem) => kind === problem.kind && detail === problem.detail)), [], "nothing is taken away");
  assert.deepEqual([added.map(({ kind }) => kind), after.problems.length], [["missed"], before.problems.length + 1]);
  assert.deepEqual([after.verdict, after.count], ["UNVERIFIED", before.count]);
});

test("F3 (derived): a settlement that fits does clear the call it was uncertain about", () => {
  const { ledger, b, inherited, settlement } = nearlyFull();
  ledger.present("b", { run: "r", ...b, nonce: nonce(), ...neverCopied, missed: 0, open: [name(inherited[1])] });
  assert.ok(kinds(ledger.report("r")).includes("uncertain"), "control: the call is reported");
  assert.equal(ledger.settle("b", settlement(1)).settled, "separate");
  assert.ok(!kinds(ledger.report("r")).includes("uncertain"));
});

// F7

test("F7: a run may announce 10,000 forks, the next new one is a 400, and a known one is still accepted", async () => {
  const ledger = new Ledger(":memory:");
  const { send } = await served(ledger);
  const announced = (n: number) => ({ id: `fork-${n}`, source: "a", count: 1 });
  const announce = async (n: number, run = "r"): Promise<number> => (await send(host, `/forktallie/forking?run=${run}`, announced(n))).status;
  const fulfil = async (n: number): Promise<number> => (await send(host, `/forktallie/expect?run=r&forking=fork-${n}`, [{ machine: `child-${n}`, from: "a", at: 1000 }])).status;
  for (let n = 1; n < 10_000; n++) ledger.forking("r", announced(n));
  assert.equal(await announce(10_000), 200, "the 10,000th");
  assert.equal(await announce(10_001), 400, "one more");
  for (const known of [1, 10_000]) assert.equal(await announce(known), 200, `number ${known} again`);
  assert.equal(await announce(10_001), 400, "one more is still refused");
  assert.equal(await announce(10_001, "s"), 200, "another run has its own limit (derived)");
  assert.deepEqual([await fulfil(10_000), await fulfil(10_001)], [200, 400], "the 10,000th was kept, and the one after it was not");
});
