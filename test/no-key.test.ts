// No error has a key or a token in it, in whatever form it comes back: not what the package throws, and not what the service
// writes to its log.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { inspect } from "node:util";
import { Ledger } from "../src/core/ledger.ts";
import { serve } from "../src/service/server.ts";
import type { OciMachine } from "virtax";
import { ask, excerpt, forward } from "../src/ask.ts";
import { cleanText, without } from "../src/lineage/clean-text.ts";
import { Run, VirtaxFailure, type RunClient, type Saved } from "../src/virtax.ts";
import { loadHandOver, loadStation } from "./workers.ts";

/** Made for this test, and of use nowhere. */
const token = "Kq7/Zw3+Xv9=Tn5-Hb2_Rm8c", address = "http://collector.invalid";
const asCode = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]+/g, "-");
const forms = [token, asCode(token), encodeURIComponent(token), Buffer.from(token).toString("hex"), Buffer.from(token).toString("base64")];
/** Looks for the first and the last letters of each form, as a part would tell some of it too. */
function assertNone(said: string, why: string): void {
  for (const form of forms) for (const part of [form.slice(0, 10), form.slice(-10)]) assert.ok(!said.toLowerCase().includes(part.toLowerCase()), `${why}: ${said}`);
}
const thrownBy = (work: () => Promise<unknown>): Promise<Error> => work().then(() => assert.fail("it did not fail"), (error: unknown) => error as Error);

for (const form of forms) test(`an answer that repeats what it was sent as ${form.slice(0, 6)}… is told without it`, async () => {
  const said = `refused ${form} here`, headers = { authorization: `Bearer ${token}` };
  assert.equal(excerpt(said, token), "refused [token] here");
  assert.match((await thrownBy(() => ask(async () => new Response(said, { status: 403 }), address, { headers }))).message, /answered 403: refused \[token\] here$/);
  assertNone(inspect(await thrownBy(() => ask(async () => { throw new TypeError(said, { cause: new Error(said) }); }, address, { headers })), { depth: null }), "no answer");
  for (const answer of [said, JSON.stringify({ error: said })]) {
    const run = new Run({} as RunClient, { run: "r", collect: { url: address, token }, fetch: async () => new Response(answer) });
    assert.match((await thrownBy(() => run.expect({ id: "mch_a" } as never))).message, /refused \[token\] here/);
  }

  const [handOver, Station] = [await loadHandOver(), await loadStation()], logged: string[] = [], { error } = console;
  console.error = (...all: unknown[]): void => { logged.push(all.join(" ")); };
  try {
    for (const send of [async () => new Response(said, { status: 401 }), async () => { throw new TypeError(said, { cause: new Error(said) }); }]) {
      const station = new Station(":memory:", { worker: "one" }), stop = new AbortController();
      await handOver(station, { url: address, token, signal: stop.signal, wait: async () => { stop.abort(); }, send });
      station.close();
    }
  } finally {
    console.error = error;
  }
  assert.equal(logged.length, 2, "control: it says what is wrong");
  for (const line of logged) assert.match(line, /refused \[token\] here/);
});

test("the headers that a trace is sent with are not told either", async () => {
  const said = await thrownBy(() => forward(async () => new Response(`no team has ${token}`, { status: 401 }), { resourceSpans: [] }, address, { "x-team-key": token }));
  assert.match(said.message, /answered 401: no team has \[token\]$/);
});

test("all texts lose the key of the environment, any other bearer, and each part of a secret that has 12 letters or more", () => {
  const before = process.env["VIRTAX_API_KEY"], secrets = new Map([[token, "[token]"]]);
  process.env["VIRTAX_API_KEY"] = "vx_key_made_up_0123456789";
  try {
    assert.equal(excerpt("vx_key_made_up_0123456789, bearer another-one and more", token), "[key], Bearer [key] and more");
    for (const said of [`Bearer ${token}`, `Bearer ${token.slice(5)}`, `Bearer ${token.slice(0, 12)}`]) assert.equal(without(said, secrets), "Bearer [token]");
    assert.equal(cleanText(new Error("refused key_made_up_01")), "Error: refused [key]");
    assert.equal(without("the token is missing or wrong", secrets), "the token is missing or wrong");
  } finally {
    if (before === undefined) delete process.env["VIRTAX_API_KEY"];
    else process.env["VIRTAX_API_KEY"] = before;
  }
});

for (const [what, failure, says, elsewhere] of [
  ["Virtax refuses the lookup", { class: "forbidden", code: `refused-bearer-${asCode(token)}`, proposed: true }, "forkex failed: Virtax refused or failed: forbidden", false],
  ["the lookup breaks", undefined, "forkex failed: Error: refused Bearer [key]", true],
] as const) test(`when ${what}, the service's log says so without what was repeated in it`, async () => {
  const refusal = Object.assign(new Error(`refused Bearer ${token}`, { cause: `Bearer ${token}` }), failure ? { failure } : { sent: token });
  const server = serve(new Ledger(":memory:"), { whoIs: async () => { throw refusal; }, isHost: () => false }), logged: string[] = [], { error } = console;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  console.error = (...all: unknown[]): void => { logged.push(all.map((one) => (typeof one === "string" ? one : inspect(one))).join(" ")); };
  try {
    const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`);
    assert.deepEqual([answer.status, await answer.json()], [500, { error: "forkex failed; its log says why" }]);
  } finally {
    console.error = error;
    server.close();
  }
  assert.equal(logged.length, 1);
  assertNone(logged[0]!, "the log");
  const [first, ...rest] = logged[0]!.split("\n");
  assert.equal(first, says);
  assert.equal(rest.length > 0 && rest.every((line) => /^ +at /.test(line)), elsewhere, "where it happened, unless it was in Virtax");
});

/** A cluster in which all goes well but `fails`, and a run on it whose service says yes to everything. */
function setting(fails: string, thrown: unknown, atOnce = false) {
  const source = { id: "mch_a", kind: "oci", on: "worker-1", phase: "running", devices: [] }, point = { id: "pnt_a", of: "mch_a", disks: { boot: "dsk_a" }, shape: { devices: [] }, labels: { "forkex.run": "r" } };
  const does = (name: string, gives: unknown) => (): Promise<unknown> => {
    if (name !== fails) return Promise.resolve(gives);
    if (atOnce) throw thrown;
    return Promise.reject(thrown);
  };
  const client = {
    machine: { capture: does("machine.capture", point), get: does("machine.get", source), create: does("machine.create", { ...source, id: "mch_b" }), list: does("machine.list", []), stop: does("", {}), remove: does("", {}) },
    disk: { copy: does("disk.copy", { id: "dsk_b" }), list: does("disk.list", []), remove: does("", {}) },
    image: { point: does("image.point", {}) }, point: { remove: does("", {}) }, node: { list: does("node.list", [{ name: "worker-1", membership: "serving", health: "alive" }]) },
  } as unknown as RunClient;
  const send = (async (url: string, init?: RequestInit) => {
    const { pathname } = new URL(url), body = JSON.parse(String(init?.body ?? "null")) as { id: string } | { machine: string }[];
    return Response.json(pathname === "/healthz" ? { now: 1 } : Array.isArray(body) ? { expected: body.map(({ machine }) => machine) } : { forking: body.id });
  }) as unknown as typeof fetch;
  return { run: new Run(client, { run: "r", service: address, fetch: send }), source: source as unknown as OciMachine, saved: { point, at: 1 } as unknown as Saved };
}
type Set = ReturnType<typeof setting>;
const pointing = ({ run, source }: Set) => run.point(source), forking = ({ run, source }: Set) => run.fork(source, 2, { on: "worker-1" });
const rolling = async ({ run, source, saved }: Set) => { await run.expect(source); return run.rollback(source, saved, { on: "worker-1" }); };
const steps: [string, string, ((set: Set) => Promise<unknown>)[]][] = [
  ["node.list", "looking for the workers", [forking, rolling]], ["machine.capture", "saving the point", [pointing, forking]], ["machine.get", "looking at the source machine", [forking]],
  ["disk.copy", "copying the disk", [forking, rolling]], ["image.point", "looking at the point", [forking, rolling]], ["machine.create", "making the machine", [forking, rolling]],
];
for (const [call, step, methods] of steps) test(`when Virtax fails at ${call}, Run says at which step and how, and nothing else of it`, async () => {
  const message = `refused Bearer ${token}`, refused = (failure?: object) => Object.assign(new Error(message, { cause: message }), { sent: token }, failure && { failure: { ...failure, message, name: token } });
  for (const [thrown, kind, code, says] of [
    [refused({ class: "forbidden", code: "refused" }), "forbidden", "refused", `${step} failed: forbidden, refused`],
    [refused({ class: "forbidden", code: asCode(message), proposed: true }), "forbidden", undefined, `${step} failed: forbidden`],
    [refused({ class: "forbidden", code: asCode(message) }), "forbidden", undefined, `${step} failed: forbidden`],
    [refused(), undefined, undefined, `${step} failed, and Virtax did not say of what kind the failure is`],
    [message, undefined, undefined, `${step} failed, and Virtax did not say of what kind the failure is`],
    [{ get failure() { throw new Error(message); } }, undefined, undefined, `${step} failed, and Virtax did not say of what kind the failure is`],
  ] as const) for (const atOnce of [false, true]) for (const method of methods) {
    const error = await thrownBy(() => method(setting(call, thrown, atOnce)));
    assert.ok(error instanceof VirtaxFailure, inspect(error));
    assert.deepEqual([error.message, error.step, error.kind, error.code], [says, step, kind, code]);
    assertNone(inspect(error, { depth: null, showHidden: true }) + error.stack + JSON.stringify(error) + String(error.cause), "the error");
  }
});
