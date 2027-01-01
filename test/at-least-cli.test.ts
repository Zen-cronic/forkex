// E9 and E10: `forkex undone RUN --at-least`, run as a process against a service on a loopback port.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { Operation, Report } from "../src/core/ledger.ts";
import { loadAtLeast } from "./at-least-of.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const call = (machine: string, seq: number, response: string | null, name = "chat"): Operation => ({ epoch: `night/${machine}`, seq, machine, name, outcome: response === null ? null : "ok", response, from: null });
/** mch_b took the place of mch_a, from a point after its first call. Whether mch_a closed makes the verdict. */
const run = (name: string, verdict: Report["verdict"], later: Operation[], kind = "unclosed"): Report => ({
  run: name, verdict, count: 1 + later.length, carried: [], operations: [call("mch_a", 1, "msg-1"), ...later],
  epochs: [
    { id: "night/mch_a", machine: "mch_a", parent: null, at: null, closed: verdict === "VERIFIED" ? 1 : 0, operations: 1 + later.length, lacks: [] },
    { id: "night/mch_b", machine: "mch_b", parent: "night/mch_a", at: 1, closed: 1, operations: 0, lacks: [] },
  ],
  machines: [{ machine: "mch_a", from: null, replaces: null }, { machine: "mch_b", from: "mch_a", replaces: "mch_a" }],
  problems: verdict === "VERIFIED" ? [] : [{ kind, detail: "night/mch_a has not said it is done" } as Report["problems"][number]],
});
const two = [call("mch_a", 2, "msg-2"), call("mch_a", 3, "msg-3", "charge")], open = [call("mch_a", 4, null), call("mch_a", 5, null, "refund")];
/** As it stands in a name or an id, and as it is printed. */
const raw = "a\nb\tc\u001b[31m\u009b1m", escaped = "a\\nb\\tc\\u001b[31m\\u009b1m";
const all = [
  run("closed", "VERIFIED", two), run("closed-nothing", "VERIFIED", []), { ...run("closed-old", "VERIFIED", two), carried: undefined } as unknown as Report,
  run("both", "UNVERIFIED", [...two, ...open]), run("two", "UNVERIFIED", two), run("one", "UNVERIFIED", two.slice(0, 1)), run("open-one", "UNVERIFIED", open.slice(0, 1)),
  run("one-and-one", "UNVERIFIED", [two[0]!, open[0]!]), run("nothing", "UNVERIFIED", []), run("missed", "UNVERIFIED", two, "missed"),
  run("messy", "UNVERIFIED", [call("mch_a", 2, `msg_${raw}`, `chat_${raw}`), call("mch_a", 3, null, `open_${raw}`)]),
];
const reports = new Map(all.map((one) => [one.run, one]));

const servers: Server[] = [];
let service = "", nobody = "";
const listen = async (server: Server): Promise<string> => {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};
before(async () => {
  service = await listen(createServer((asked, answer) => {
    const { pathname, searchParams } = new URL(asked.url ?? "/", "http://service.invalid");
    const body = asked.method === "GET" && pathname === "/forkex/report" ? reports.get(searchParams.get("run") ?? "") : undefined;
    answer.writeHead(body ? 200 : 400, { "content-type": "application/json" }).end(JSON.stringify(body ?? { error: "refused" }));
  }));
  // A port that was just free, with nobody behind it.
  const gone = createServer();
  nobody = await listen(gone);
  await new Promise((resolve) => gone.close(resolve));
});
after(() => { for (const server of servers) server.close(); });
const forkex = (args: string[], address = service): Promise<{ code: number | null; out: string; all: string }> =>
  new Promise((resolve) => {
    const child = execFile(process.execPath, [cli, ...args], { env: { ...process.env, FORKEX_SERVICE: address }, timeout: 20_000 }, (_error, out, err) => resolve({ code: child.exitCode, out, all: out + err }));
  });
const lines = (out: string): string[] => out.split("\n").filter((line) => line !== "");
/** The lines about calls, without the space that puts them in columns. */
const calls = (out: string): string[] => lines(out).filter((line) => line.includes("night/mch_")).map((line) => line.trim().replace(/\s{2,}/g, "  "));
/** That these lines are there, in this order. */
const inOrder = (out: string, wanted: readonly (string | RegExp)[]): void => {
  let from = 0;
  for (const one of wanted) {
    const at = lines(out).findIndex((line, index) => index >= from && (typeof one === "string" ? line === one : one.test(line)));
    assert.ok(at >= 0, `no line ${one} after line ${from} of:\n${out}`);
    from = at + 1;
  }
};
const incomplete = "The run is UNVERIFIED, so this list may not be complete.";

test("E9: of an UNVERIFIED run it prints the calls that are certainly undone, then those without an answer's id, and exits 0", async () => {
  const { code, out } = await forkex(["undone", "both", "--at-least"]);
  inOrder(out, [
    incomplete, "At least 2 calls are undone: the provider answered them, and no machine in place remembers them.", /night\/mch_a#2/, /night\/mch_a#3/,
    "2 more calls have no answer ID, and no machine in place remembers them. The provider may have answered them, so check there before you repeat them.", /night\/mch_a#4/, /night\/mch_a#5/,
  ]);
  assert.equal(lines(out)[0], incomplete);
  const said = calls(out);
  assert.equal(said.length, 4, "a line for each, and none for the call that was kept");
  for (const [index, words] of [["chat", "mch_a", "2", "msg-2"], ["charge", "mch_a", "3", "msg-3"], ["chat", "mch_a", "4"], ["refund", "mch_a", "5"]].entries()) {
    for (const word of words) assert.ok(said[index]!.split("  ").includes(word), `line ${index + 1} says ${word}: ${said[index]}`);
  }
  assert.equal(code, 0);
});
test("E9: the lines of the undone calls are those that undone prints of the same run once it is VERIFIED", async () => {
  const [now, later] = [await forkex(["undone", "two", "--at-least"]), await forkex(["undone", "closed"])];
  assert.equal(calls(later.out).length, 2);
  assert.deepEqual(calls(now.out), calls(later.out));
  assert.doesNotMatch(now.out, /no answer ID/, "nothing is said of calls without an id when there are none");
  assert.equal(now.code, 0);
});
test("E9: one call is undone, and one more has no answer's id", async () => {
  const { code, out } = await forkex(["undone", "one-and-one", "--at-least"]);
  inOrder(out, [incomplete, /^At least 1 call is undone: /, /night\/mch_a#2/, /^1 more call has no answer ID, /, /night\/mch_a#4/]);
  assert.doesNotMatch(out, /\b1 (more )?calls\b/);
  assert.equal(code, 0);
});
test("E9: it says so when no call is certainly undone, and exits 0", async () => {
  const { code, out } = await forkex(["undone", "nothing", "--at-least"]);
  assert.deepEqual(lines(out), [incomplete, "No call is certainly undone."]);
  assert.equal(code, 0);
});
test("E9: with no call certainly undone, those without an answer's id are still listed", async () => {
  const { code, out } = await forkex(["undone", "open-one", "--at-least"]);
  inOrder(out, [incomplete, "No call is certainly undone.", /^1 more call has no answer ID, /, /night\/mch_a#4/]);
  assert.doesNotMatch(out, /At least/);
  assert.equal(code, 0);
});
test("E9: when it is not sure it says why, and exits 1", async () => {
  const { code, out } = await forkex(["undone", "missed", "--at-least"]), said = (await loadAtLeast())(reports.get("missed")!);
  assert.ok(!said.sure);
  assert.deepEqual(lines(out), [`not sure: ${said.why}`]);
  assert.equal(code, 1);
});
for (const [name, code] of [["closed", 0], ["closed-nothing", 0], ["closed-old", 1]] as const) {
  test(`E9: of a VERIFIED run it prints what undone prints, and exits ${code}: ${name}`, async () => {
    const [plain, asked] = [await forkex(["undone", name]), await forkex(["undone", name, "--at-least"])];
    assert.deepEqual([asked.code, asked.out], [plain.code, plain.out]);
    assert.equal(asked.code, code);
  });
}
for (const [name, code] of [["both", 0], ["nothing", 0], ["closed", 0], ["missed", 1]] as const) {
  test(`E9: --json prints the whole answer and nothing else, and exits ${code}: ${name}`, async () => {
    const asked = await forkex(["undone", name, "--at-least", "--json"]);
    assert.equal(asked.code, code);
    assert.deepEqual(JSON.parse(asked.out), JSON.parse(JSON.stringify((await loadAtLeast())(reports.get(name)!))));
  });
}
test("E9: it exits 2 when the service cannot be reached or answers an error, and says nothing of calls", async () => {
  for (const [name, address] of [["both", nobody], ["refused", service]] as const) {
    const { code, out, all } = await forkex(["undone", name, "--at-least"], address);
    assert.equal(code, 2);
    assert.doesNotMatch(out, /undone|not sure/);
    assert.match(all, /\/forkex\/report/, "it has asked for the report");
  }
});
test("E9: it is not for one machine: with MACHINE it exits 2 and says how to call it", async () => {
  // The control: without the machine the same call is a right one.
  assert.equal((await forkex(["undone", "both", "--at-least"])).code, 0);
  const { code, out, all } = await forkex(["undone", "both", "mch_b", "--at-least"]);
  assert.equal(code, 2);
  assert.equal(out, "");
  assert.match(all, /forkex undone/);
});
test("E9 (derived): the usage names --at-least", async () => {
  assert.match((await forkex([])).all, /--at-least/);
});
test("E9 (derived): a name or an answer's id with line breaks and other control characters stays on one line, in both lists", async () => {
  const { code, out } = await forkex(["undone", "messy", "--at-least"]);
  assert.equal(code, 0);
  for (const line of lines(out)) assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(line), `no control character in ${JSON.stringify(line)}`);
  const said = calls(out);
  assert.equal(said.length, 2);
  for (const word of ["chat_", "msg_"]) assert.ok(said[0]!.includes(word + escaped), `${word} as JSON writes it`);
  assert.ok(said[1]!.includes(`open_${escaped}`));
});

const hint = (name: string): string => `forkex undone ${name} --at-least lists those that are certain`;
for (const name of ["both", "nothing"]) {
  test(`E10: undone says where the certain ones are listed when it is not sure and --at-least is: ${name}`, async () => {
    const { code, out } = await forkex(["undone", name]);
    assert.deepEqual(lines(out), ["not sure: the run is UNVERIFIED", hint(name)]);
    assert.equal(code, 1);
  });
}
test("E10: it says nothing of --at-least when that is not sure either, when the run is VERIFIED, with --json, or with MACHINE", async () => {
  assert.ok((await forkex(["undone", "both"])).out.includes(hint("both")), "control: it does for this run");
  for (const [args, code] of [[["missed"], 1], [["closed"], 0], [["closed-old"], 1], [["both", "--json"], 1], [["both", "mch_b"], 1]] as const) {
    const answer = await forkex(["undone", ...args]);
    assert.equal(answer.code, code, args.join(" "));
    assert.doesNotMatch(answer.all, /--at-least/, args.join(" "));
  }
  assert.deepEqual(JSON.parse((await forkex(["undone", "both", "--json"])).out), { sure: false, why: "the run is UNVERIFIED" });
});
