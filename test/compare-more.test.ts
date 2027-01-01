// What else `forkex compare` must not take for agreement, and files that come in other ways.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { compareList, recordsIn, unregistered } from "../src/core/compare-list.ts";
import type { Operation, Problem, Report } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";
import { agree, asked, command, compare, endAll, host, keyOf, page, plain, record, Run, write } from "./compare-of.ts";
import { World } from "./world.ts";

after(endAll);
const report = (operations: Partial<Operation>[], carried: Report["carried"] = [], problems: Report["problems"] = []): Report => ({
  run: "night", verdict: "UNVERIFIED", count: operations.length, epochs: [], problems, machines: [], carried,
  operations: operations.map((one, index) => ({ epoch: "night/mch_a/7ffc", seq: index + 1, machine: "mch_a", name: "chat", outcome: "ok", response: null, from: null, ...one })),
});
const call = "night/mch_a/7ffc#1", key = keyOf(call);
const kinds = (said: Report, records: { id: string; key: string | null }[]): string[] => {
  const { agrees, found } = compareList(said, records, true), all = found.filter(({ kind }) => kind !== "same").map(({ kind, response }) => `${kind} ${response}`).sort();
  assert.equal(agrees, all.length === 0);
  return all;
};

describe("compare: no agreement", () => {
  test("an answer that a copy got and that has no call of its own in the report has to be in the list too", () => {
    const said = report([{ response: "x" }], [{ machine: "mch_b", origin: call, response: "y" }]);
    assert.deepEqual(kinds(said, [{ id: "x", key }]), ["unlisted y"]);
    assert.deepEqual(kinds(said, [{ id: "x", key }, { id: "y", key }]), []);
  });
  test("the source got an answer without an ID that could be read: the copy's answer doesn't stand for it", () => {
    const said = report([{}, { epoch: "night/mch_b/1", machine: "mch_b", response: "y", from: call }], [{ machine: "mch_b", origin: call, response: "y" }]);
    assert.deepEqual(kinds(said, [{ id: "y", key }]), ["unlisted null"]);
    assert.deepEqual(kinds(said, [{ id: "y", key }, { id: "z", key }]), ["unreported z"]);
  });
  test("the source crashed, and the list has an answer of its besides the copy's", () => {
    const said = report([{ outcome: null }, { epoch: "night/mch_b/1", machine: "mch_b", response: "y", from: call }], [{ machine: "mch_b", origin: call, response: "y" }]);
    assert.deepEqual(kinds(said, [{ id: "y", key }, { id: "z", key }]), ["unreported z"]);
    assert.deepEqual(kinds(said, [{ id: "y", key: null }]), []);
    assert.deepEqual(kinds(said, []), ["open null", "unlisted y"].sort());
  });
  test("a key that names no call isn't made good by an answer ID that is known", () => {
    assert.deepEqual(kinds(report([{ response: "x" }]), [{ id: "x", key: keyOf("night/mch_a/7ffc#01") }]), ["outside x"]);
  });
  test("a report with problems that it doesn't list", () => {
    assert.equal(compareList(report([{ response: "x" }], [], [{ kind: "more", detail: "" }]), [{ id: "x", key }], true).agrees, false);
  });
  test("a report that says there were calls it doesn't have rules out a 0, and one that is UNVERIFIED for another reason does not", () => {
    const all: Record<Problem["kind"], boolean> = {
      missed: false, gap: false, absent: false, conflict: false, more: false, unheard: false,
      unsettled: true, uncertain: true, silent: true, unexpected: true, undeclared: true, forking: true, unclosed: true, restarted: true, repeated: true, twice: true,
    };
    for (const [kind, may] of Object.entries(all)) assert.equal(compareList(report([{ response: "x" }], [], [{ kind: kind as Problem["kind"], detail: "" }]), [{ id: "x", key }], true).agrees, may, kind);
    assert.equal(compareList(report([{ response: "x" }], [], [{ kind: "of a later service" as Problem["kind"], detail: "" }]), [{ id: "x", key }], true).agrees, false);
  });
  test("a worker that hasn't told everything yet: it says so, and exits 1", async () => {
    const { run, calls } = plain(["chatcmpl-1"]), whole = run.ledger.report("night"), list = [page([record("chatcmpl-1", keyOf(calls[0]!))])];
    agree(await asked(run, list));
    run.ledger.report = () => ({ ...whole, verdict: "UNVERIFIED", problems: [{ kind: "unheard", detail: "ben-desk has not said that this was all" }] });
    assert.equal((await asked(run, list)).agrees, false);
    assert.deepEqual((await compare(run, list)).lines, ["night: UNVERIFIED, 1 call. The provider's list has 1.", "A worker hasn't told everything yet, so calls may be missing in Forkex's list."]);
  });
  test("how many calls were not registered is said only when the report says it", () => {
    const of = (...problems: [Problem["kind"], string][]): string | undefined => unregistered(report([], [], problems.map(([kind, detail]) => ({ kind, detail }))));
    assert.equal(of(["unclosed", ""]), undefined);
    assert.equal(of(["missed", "1 call of r/a/1 ran with the ledger out of reach"]), "1 call");
    assert.equal(of(["missed", "1 call of r/a/1 ran with the ledger out of reach"], ["missed", "12 calls of r/a/1 ran with the ledger out of reach"]), "12 calls");
    // The second machine may be a copy, and then it counts the call of the first again.
    assert.equal(of(["missed", "1 call of r/a/1 ran with the ledger out of reach"], ["missed", "1 call of r/b/1 ran with the ledger out of reach"]), "calls");
    assert.equal(of(["missed", "1 call of r/a/1 ran with the ledger out of reach"], ["gap", "b remembers call 2 of r/a/1, which was never registered"]), "calls");
    assert.equal(of(["missed", "r/a/1 has all the calls it may have, so what it does there is not counted"]), "calls");
  });
  test("calls that ran while the service was out of reach, and a second answer that the report leaves out: it says so, and exits 1", async () => {
    const run = new Run(), first = run.call("chatcmpl-1"), { epoch, seq } = { epoch: first.slice(0, first.lastIndexOf("#")), seq: 1 };
    const close = { run: "night", epoch, last: seq, open: [], came: null };
    tell(run.ledger, "mch_a", "/forkex/present", JSON.stringify({ ...close, missed: 2, nonce: "close" }));
    const list = [page([record("chatcmpl-1", keyOf(first))])], answer = await asked(run, list), said = await compare(run, list);
    assert.deepEqual([answer.agrees, answer.found.map(({ kind }) => kind)], [false, ["same"]]);
    assert.deepEqual(said.lines, ["night: UNVERIFIED, 1 call. The provider's list has 1.", "Forkex couldn't register 2 calls, so calls may be missing in its list."]);
    const other = new Run(), call = other.call("chatcmpl-1");
    other.end(call, "chatcmpl-2");
    other.close();
    assert.deepEqual(other.ledger.report("night").problems.map(({ kind }) => kind), ["conflict"], "control");
    assert.equal((await compare(other, [page([record("chatcmpl-1", keyOf(call))])])).lines.at(-1), "Forkex couldn't register calls, so calls may be missing in its list.");
  });
  test("a call that failed is in order only while the list has nothing of it", () => {
    const said = report([{ outcome: "error" }, { response: "x" }]), second = { id: "x", key: keyOf("night/mch_a/7ffc#2") };
    assert.deepEqual(kinds(said, [second]), []);
    assert.deepEqual(kinds(said, [second, { id: "y", key }]), ["unreported y"]);
    assert.deepEqual(kinds(said, [second, { id: "y", key: null }]), ["outside y"]);
  });
  test("run names and answer IDs that run into each other are told apart", () => {
    const said = report([{ epoch: "r", response: "#2 x" }, { epoch: "r#1 ", response: "x" }]);
    assert.deepEqual(kinds(said, [{ id: "#2 x", key: keyOf("r#1") }, { id: "x", key: keyOf("r#1 #2") }]), []);
    assert.deepEqual(kinds(said, [{ id: "#2 x", key: keyOf("r#1 #2") }, { id: "x", key: keyOf("r#1") }]), ["twice #2 x", "twice x"]);
  });
});

describe("compare: files that come in other ways", () => {
  test("two files, or one twice, are a wrong call, and neither the files nor the run are asked for", async () => {
    const { url, heard } = await host(plain().run.ledger), list = write(JSON.stringify(page([])));
    for (const files of [["/nowhere.json", list], [list, "/nowhere.json"], [list, list], ["", list]]) {
      const said = await command(["compare", "night", ...files.flatMap((file) => ["--with", file])], url);
      assert.deepEqual([said.code, said.out], [2, ""]);
      assert.match(said.err, /^usage:/);
      assert.doesNotMatch(said.err, /cannot be read/);
    }
    assert.deepEqual(heard, []);
  });
  const { run, calls } = plain(), text = JSON.stringify(page(calls.map((one, index) => record(`chatcmpl-${index + 1}`, keyOf(one)))));
  test("a list from a pipe is read, and one without an end is refused at 64 MiB", async () => {
    const { url } = await host(run.ledger);
    // A pipe says that it has no bytes, and /dev/zero has no end.
    const child = spawn("sh", ["-c", "cat \"$1\" | \"$2\" --no-warnings src/cli.ts compare night --with /dev/stdin --service \"$3\"", "sh", write(text), process.execPath, url], { cwd: new URL("..", import.meta.url), stdio: "inherit" });
    assert.deepEqual(await once(child, "exit"), [0, null]);
    const endless = await command(["compare", "night", "--with", "/dev/zero"], url);
    assert.deepEqual([endless.code, endless.out], [2, ""]);
    assert.match(endless.err, /^\/dev\/zero is longer than 64 MiB$/m);
  });
  test("a file with a byte order mark is read, and one that isn't UTF-8 is refused", async () => {
    agree(await asked(run, write(`\ufeff${text}`)));
    const said = await compare(run, write(Buffer.concat([Buffer.from(text.slice(0, -1)), Buffer.from([0xff]), Buffer.from("}")])));
    assert.deepEqual([said.code, said.out], [2, ""]);
    assert.match(said.err, /is not UTF-8$/m);
  });
  test("the name of the file stays on its line", async () => {
    const said = await compare(run, "/nowhere/a\u001b[31m\nVERIFIED.json");
    assert.equal(said.code, 2);
    assert.equal(said.err.trimEnd(), "/nowhere/a\\u001b[31m\\nVERIFIED.json cannot be read: ENOENT");
  });
  test("a token or a key in a machine's name, an answer ID or the name of the file is not printed", async () => {
    // Made up. The key has the token in it, and neither may leave a part of itself.
    const token = "made-up-0123456789", key = `${token}-and-more-of-a-key`, machine = `mch_${token}_${key}`;
    for (const env of [{ FORKEX_COLLECT_TOKEN: token, VIRTAX_API_KEY: key }, { VIRTAX_API_KEY: key, FORKEX_COLLECT_TOKEN: "" }]) {
      const run = `night-${key}`, named = new Run(run), its = named.call("chatcmpl-1", "ok", machine), { url } = await host(named.close(machine).ledger);
      const list = write(JSON.stringify(page([record(`chatcmpl-${key}`, null, run)]))), said = await command(["compare", run, "--with", list], url, env);
      assert.equal(said.code, 1, said.err);
      assert.equal(said.lines.length, 4, said.out);
      assert.match(said.out, /outside: chatcmpl-\[key\]\. /);
      assert.ok(said.out.includes(env.FORKEX_COLLECT_TOKEN ? "mch_[token]_[key]. The provider's" : `mch_${token}_[key]. The provider's`), said.out);
      assert.ok(!said.out.includes(key) && !said.out.includes("more-of-a-key") && its.includes(key), said.out);
      const json = await command(["compare", run, "--with", list, "--json"], url, env), safe = (text: string): string => text.replaceAll(key, "[key]").replaceAll(env.FORKEX_COLLECT_TOKEN || key, "[token]");
      assert.equal(json.code, 1, json.err);
      assert.deepEqual(JSON.parse(json.out), {
        run: "night-[key]", verdict: "VERIFIED", calls: 1, records: 1, complete: true, agrees: false,
        found: [{ kind: "outside", response: "chatcmpl-[key]", call: null, machine: null }, { kind: "unlisted", response: "chatcmpl-1", call: safe(its), machine: safe(machine) }],
      });
      const missing = await command(["compare", "night", "--with", `/nowhere/${key}.json`], url, env);
      assert.deepEqual([missing.code, missing.out, missing.err.trimEnd()], [2, "", "/nowhere/[key].json cannot be read: ENOENT"]);
    }
  });
  test("each refusal says where, and nothing of the text", () => {
    const one = { id: "SECRET", metadata: { run: "r", forkex: "SECRET" } }, of = (...data: unknown[]): string => JSON.stringify({ data, has_more: false });
    for (const [list, why] of [
      ["SECRET", "it has no whole JSON object, as the provider's list is"], ["}{}", "it has no whole JSON object, as the provider's list is"], [" ", "it is empty"],
      [`${of(one)}{"SECRET": SECRET}`, "page 2 is not one JSON object, as the provider's list is"], [`${of(one)}{"data": [`, "what follows page 1 is not another whole page"],
      [of(one, { ...one, metadata: { run: "r" } }), "record 2 of page 1 has the ID of one before it, and not its key"], [of(one, { id: "x", metadata: { run: "SECRET" } }), "record 2 of page 1 is of another run"],
      [of(one) + of(one, { metadata: {} }), "record 2 of page 2 has no ID"], [of({ id: "x", metadata: ["SECRET"] }), "record 1 of page 1 has metadata that is no object"],
    ] as const) assert.throws(() => recordsIn(list, "r"), { message: why });
    assert.throws(() => recordsIn(`{"data": ${"[".repeat(1_000_000)}}`, "r"), ({ message }: Error) => message.startsWith("page 1 is not one JSON object"));
  });
  test("64 MiB of text are read in less than 10 s", () => {
    const long = JSON.stringify({ data: [{ id: "x", input: "}\\\"{".repeat(2 ** 23) }], has_more: false });
    const began = performance.now();
    assert.deepEqual(recordsIn(long, "r"), { records: [{ id: "x", key: null }], complete: true });
    assert.ok(performance.now() - began < 10_000);
  });
});

test("compare: a call that a copy sent again after a rollback is in both lists, each answer once", async () => {
  const w = new World();
  await w.work("A", "one");
  await w.begin("A");
  const p = await w.point("A");
  await w.finish("A", "two");
  await w.from(p, "B", "A");
  await w.finish("B", "three");
  await w.close("A", "B");
  const [first, second] = w.ledger.report("r").operations.filter(({ from }) => from === null).map(({ epoch, seq }) => keyOf(`${epoch}#${seq}`)) as [string, string];
  const answer = await asked(Object.assign(new Run("r"), { ledger: w.ledger }), [page([record("one", first, "r"), record("two", second, "r"), record("three", second, "r")])]);
  agree(answer);
  assert.deepEqual(answer.found.map(({ machine, call: its }) => `${machine} ${its}`).sort(), [`A ${first.slice(0, -17)}`, `A ${second.slice(0, -17)}`, `B ${second.slice(0, -17)}`].sort());
});
