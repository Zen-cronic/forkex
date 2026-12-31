// Quiet points that nobody asked for change nothing: what the client and the orchestrator send, and what they are answered,
// is written down here as it was before there were any.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { Agent, closeAll, Cluster, Hand, host, Place, runOn, type Seen } from "./quiet-of.ts";

after(closeAll);
/** With a number for each random value, in the order they come. */
const plainly = (seen: readonly Seen[]): string[] => {
  const values: string[] = [];
  return seen.map(({ method, path, query, body, text }) => `${method} ${path}${query.size > 0 ? `?${query}` : ""} ${body} ${text}`
    .replaceAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|(?<![0-9a-f])(?:[0-9a-f]{24}|[0-9a-f]{32})(?![0-9a-f])/g, (value) => `<${(values.includes(value) ? values.indexOf(value) : values.push(value) - 1) + 1}>`)
    .replaceAll(/"(now|at)":\d{13}/g, '"$1":<time>'));
};
const headersOf = ({ headers }: Seen): string[] => Object.keys(headers).sort();
/** Two calls and a close, one of the calls failing. */
async function calls(waits?: boolean): Promise<Seen[]> {
  const place = await Place.of(), agent = new Agent(await place.relay("mch_a"), waits === undefined ? {} : { waits });
  place.declare(["mch_a"]);
  await agent.start("msg-1");
  await assert.rejects(agent.client.operation("chat", async () => { throw new Error("the provider failed"); }), /the provider failed/);
  await agent.client.close();
  assert.deepEqual(agent.problems, []);
  return place.seen;
}
const input = "74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b", epoch = "r/mch_a/<2>";
const asBefore = [
  `POST /forkex/claim {"run":"r","epoch":null,"last":0,"nonce":"<1>","attempt":1,"name":"chat","input":"${input}","closes":0,"had":0,"first":"<1>","open":[],"missed":0,"seen":{}} {"granted":{"epoch":"${epoch}","seq":1}}`,
  `POST /forkex/settle {"run":"r","epoch":"${epoch}","seq":1,"current":"${epoch}","last":1,"claim":"<1>","nonce":"<3>","attempt":1,"outcome":"ok","response":"msg-1","seen":{}} {"settled":"recorded"}`,
  `POST /forkex/claim {"run":"r","epoch":"${epoch}","last":1,"nonce":"<4>","attempt":1,"name":"chat","input":"${input}","closes":0,"had":1,"open":[],"missed":0,"seen":{}} {"granted":{"epoch":"${epoch}","seq":2}}`,
  `POST /forkex/settle {"run":"r","epoch":"${epoch}","seq":2,"current":"${epoch}","last":2,"claim":"<4>","nonce":"<5>","attempt":1,"outcome":"error","response":null,"seen":{}} {"settled":"recorded"}`,
  `POST /forkex/present {"run":"r","epoch":"${epoch}","granted":{"${epoch}":2},"unanswered":[],"settling":{},"last":2,"came":null,"closes":1,"nonce":"<6>","attempt":1,"open":[],"missed":0,"seen":{}} {"epoch":"${epoch}"}`,
];
const usual = ["accept", "accept-encoding", "accept-language", "connection", "content-length", "content-type", "host", "sec-fetch-mode", "user-agent"];

for (const [what, waits] of [["left out", undefined], ["false", false]] as const) {
  test(`with \`waits\` ${what}, the client's requests and their answers are byte for byte as before`, async () => {
    const seen = await calls(waits);
    assert.deepEqual(plainly(seen), asBefore);
    for (const one of seen) assert.deepEqual(headersOf(one), usual, one.path);
  });
}

test("with `waits` each claim has one more header, and nothing else changes", async () => {
  const seen = await calls(true);
  assert.deepEqual(plainly(seen), asBefore);
  for (const one of seen) {
    const claims = one.path === "/forkex/claim";
    assert.deepEqual(headersOf(one), claims ? [...usual, "forkex-waits"].sort() : usual, one.path);
    if (claims) assert.equal(one.headers["forkex-waits"], "1");
  }
});

test("without `quiet`, point and fork ask the service what they asked before, and the point has no `quiet`", async () => {
  const place = await Place.of(), cluster = new Cluster(place), source = cluster.add("mch_a"), run = await runOn(place, cluster);
  // A machine that says it waits makes no difference by itself.
  await new Hand(place, "mch_a").call("msg-1");
  const saved = await run.point(source);
  assert.deepEqual(Object.keys(saved), ["point", "at"]);
  assert.deepEqual(place.log.splice(0), ["GET /healthz", "POST expect", "capture", "ready", "GET /healthz"]);
  const forked = await run.fork(source, 2);
  assert.deepEqual(Object.keys(forked).sort(), ["machines", "point"]);
  assert.deepEqual(place.log, ["GET /healthz", "capture", "ready", "GET /healthz", "POST forking", "create", "create", "POST expect"]);
  const [one, two] = forked.machines.map(({ id }) => id), healthz = 'GET /healthz  {"ok":true,"version":null,"now":<time>}';
  assert.deepEqual(plainly(place.seen), [
    healthz, 'POST /forkex/expect?run=r [{"machine":"mch_a","from":null}] {"expected":["mch_a"]}', healthz,
    healthz, healthz, 'POST /forkex/forking?run=r {"id":"<1>","source":"mch_a","count":2} {"forking":"<1>"}',
    `POST /forkex/expect?run=r&forking=<1> [{"machine":"${one}","from":"mch_a","at":<time>},{"machine":"${two}","from":"mch_a","at":<time>}] {"expected":["${one}","${two}"]}`,
  ]);
  assert.ok(place.seen.every((seen) => seen.from === host && !("forkex-waits" in seen.headers)));
});

test("a client that waits is answered and counted as one that doesn't while no gate is closed", async () => {
  const reports = [];
  for (const waits of [undefined, true]) {
    const place = await Place.of(), agent = new Agent(await place.relay("mch_a"), waits === undefined ? {} : { waits });
    place.declare(["mch_a"]);
    await Promise.all(["msg-1", "msg-2", "msg-3"].map((answer) => agent.start(answer)));
    await agent.client.close();
    assert.equal(place.of("mch_a", "claim").every(({ headers }) => ("forkex-waits" in headers) === (waits === true)), true, "control: only one of them says so");
    const report = place.report(), { id } = report.epochs[0]!;
    reports.push(JSON.parse(JSON.stringify(report).replaceAll(id, "EPOCH")));
  }
  assert.equal(reports[0].verdict, "VERIFIED", "control");
  assert.deepEqual(reports[1], reports[0]);
});
