// G4 to G11: what `forkex compare RUN --with FILE` finds when it sets the provider's list of stored calls beside Forkex's.
// The command runs as a process against the real host service, and the function below it only for what G11 says of it.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Operation, Report } from "../src/core/ledger.ts";
import { Forkex } from "../src/client/index.ts";
import { tell } from "../src/service/server.ts";
import { about, agree, asked, compare, differs, differing, endAll, keyOf, loadCompareList, page, plain, record, Run, type Compared, type Listed } from "./compare-of.ts";
import { World } from "./world.ts";

after(endAll);
const apart = { concurrency: 4 };

/** A run that was played with the real client, whose machines are A, B and so on, and whose name is r. */
const played = (w: World): Run => Object.assign(new Run("r"), { ledger: w.ledger });
const idOf = (w: World, response: string): string => { const { epoch, seq } = w.ledger.report("r").operations.find((one) => one.response === response)!; return `${epoch}#${seq}`; };

describe("compare: lists that agree", apart, () => {
  test("G5, G8, G9: two lists with the same calls: exit 0, and both are named", async () => {
    const { run, calls } = plain(), said = await compare(run, [page([record("chatcmpl-2", keyOf(calls[1]!)), record("chatcmpl-1", keyOf(calls[0]!))])]);
    assert.equal(said.code, 0, said.err);
    assert.deepEqual(said.lines, ["night: VERIFIED, 2 calls. The provider's list has 2.", "Both lists have the same 2 calls."]);
    assert.ok(said.heard.length > 0 && said.heard.every((one) => one.startsWith("GET /forkex/report?run=night ")), "it asks for the report, and for nothing else");
  });
  test("G10: --json gives the whole answer, with the calls that are the same", async () => {
    const { run, calls } = plain(), answer = await asked(run, [page([record("chatcmpl-1", keyOf(calls[0]!)), record("chatcmpl-2", keyOf(calls[1]!))])]);
    answer.found.sort((a, b) => a.response!.localeCompare(b.response!));
    assert.deepEqual(answer, { run: "night", verdict: "VERIFIED", calls: 2, records: 2, complete: true, agrees: true, found: calls.map((call, index) => ({ kind: "same", response: `chatcmpl-${index + 1}`, call, machine: "mch_a" })) });
  });
  test("G5: the key that the real client gives names its call", async () => {
    const run = new Run(), keys: string[] = [];
    let drawn = 0;
    run.ledger.expect("night", [{ machine: "mch_a", from: null }]);
    const client = new Forkex({ url: "http://forkex.invalid", run: "night" }, {
      send: async (url, body) => ({ status: 200, text: JSON.stringify(tell(run.ledger, "mch_a", new URL(url).pathname, body)) }),
      random: (bytes) => String(++drawn).padStart(bytes * 2, "0"), wait: () => new Promise(() => {}),
    });
    for (const id of ["chatcmpl-1", "chatcmpl-2"]) await client.operation("chat", async ({ key }) => { keys.push(key!); return { id }; }, { responseId: (one) => one.id });
    await client.close();
    assert.equal(run.ledger.report("night").verdict, "VERIFIED", "control");
    assert.match(keys[0]!, /#1-.{16}$/s, "control: as the keys of these tests are");
    agree(await asked(run, [page(keys.map((key, index) => record(`chatcmpl-${index + 1}`, key)))]));
  });
  for (const name of ["a#1-0123456789abcdef", "night-2#7", "r#2-7471e2a9bd3245c3/mch_a/x#1-7471e2a9bd3245c3", "late night/\u00fc & more"]) {
    test(`G5: the key is read from its end, also when the run is called ${name}`, async () => {
      const { run, calls } = plain(undefined, name);
      agree(await asked(run, [page(calls.map((call, index) => record(`chatcmpl-${index + 1}`, keyOf(call), name)))]));
      differs(await asked(run, [page([record("chatcmpl-1", keyOf(calls[0]!), name), record("chatcmpl-2", keyOf(calls[0]!), name)])]), "the provider answered the first call twice", [`twice chatcmpl-2 ${calls[0]}`]);
    });
  }
  test("G5 (derived): what the client drew may have any characters", async () => {
    const { run, calls } = plain();
    agree(await asked(run, [page([record("chatcmpl-1", keyOf(calls[0]!, "0f-a#9-2b#1-c7d1")), record("chatcmpl-2", keyOf(calls[1]!, "----------------"))])]));
  });
  test("G5: a record without a key is the one call that has its answer ID", async () => {
    const { run, calls } = plain(), answer = await asked(run, [page([record("chatcmpl-1"), record("chatcmpl-2", null, null)])]);
    agree(answer);
    assert.deepEqual(answer.found.map(({ call }) => call).sort(), calls);
  });
  test("G5: a record whose metadata is null, as the provider gives it for a call that had none, is taken in", async () => {
    const { run } = plain(["chatcmpl-1"]);
    agree(await asked(run, [page([record("chatcmpl-1", null, null, { metadata: null })])]));
  });
  test("G6: a call that failed without an answer ID, and isn't in the list, is in order", async () => {
    const run = new Run(), call = run.call("chatcmpl-1");
    run.call(null, "error");
    run.close();
    const answer = await asked(run, [page([record("chatcmpl-1", keyOf(call))])]);
    agree(answer);
    assert.equal(answer.calls, 2, "it is counted");
  });
  test("G5: calls that a rollback undid are the same: both lists have them", async () => {
    const w = new World();
    await w.work("A", "one");
    const p = await w.point("A");
    await w.work("A", "two");
    await w.from(p, "B", "A");
    await w.work("B", "three");
    await w.close("A", "B");
    const answer = await asked(played(w), [page(["one", "two", "three"].map((id) => record(id, keyOf(idOf(w, id)), "r")))]);
    agree(answer);
    assert.deepEqual([answer.verdict, answer.calls, answer.records], ["VERIFIED", 3, 3]);
  });
  test("G8, G9: an UNVERIFIED run can agree: the verdict is printed and stays as it is", async () => {
    const run = new Run(), calls = [run.call("chatcmpl-1"), run.call("chatcmpl-2")], said = await compare(run, [page(calls.map((call, index) => record(`chatcmpl-${index + 1}`, keyOf(call))))]);
    assert.equal(run.ledger.report("night").verdict, "UNVERIFIED", "control: it never closed");
    assert.deepEqual(said.lines, ["night: UNVERIFIED, 2 calls. The provider's list has 2.", "Both lists have the same 2 calls."]);
    assert.equal(said.code, 0);
  });
});

describe("compare: a call that was under way at a point, and that the copy got an answer to", apart, () => {
  /** A starts a call, a point is taken, and B takes A's place and sends the same call again, with the same key. */
  const inherited = async (ofA: string | null, ofB: string): Promise<{ w: World; key: string; origin: string }> => {
    const w = new World();
    await w.begin("A");
    const p = await w.point("A");
    if (ofA !== null) await w.finish("A", ofA);
    await w.from(p, "B", "A");
    await w.finish("B", ofB);
    await w.close(...(ofA === null ? ["B"] : ["A", "B"]));
    const [{ epoch, seq }] = w.ledger.report("r").operations as [Operation];
    return { w, origin: `${epoch}#${seq}`, key: keyOf(`${epoch}#${seq}`) };
  };
  test("G5: both answers are the same as in the ledger, though their records have one key", async () => {
    const { w, key } = await inherited("x", "y"), run = played(w);
    assert.equal(w.ledger.report("r").carried?.length, 1, "control: the report says that B carried its answer");
    const answer = await asked(run, [page([record("x", key, "r"), record("y", key, "r")])]);
    agree(answer);
    assert.deepEqual([answer.calls, answer.records], [2, 2]);
  });
  test("G5: one answer that both machines read is one call in both lists", async () => {
    const { w, key } = await inherited("x", "x"), answer = await asked(played(w), [page([record("x", key, "r")])]);
    agree(answer);
    assert.deepEqual([answer.calls, answer.records], [1, 1]);
  });
  test("G5: a third answer to it is one too many", async () => {
    const { w, key, origin } = await inherited("x", "y"), answer = await asked(played(w), [page([record("x", key, "r"), record("y", key, "r"), record("z", key, "r")])]);
    differs(answer, "nobody told Forkex of the answer z", [`twice z ${origin}`]);
  });
  test("G6, G8 (derived): with the copy's answer in the list, and the source's own not, the source's is unlisted", async () => {
    const { w, key, origin } = await inherited("x", "y");
    differs(await asked(played(w), [page([record("y", key, "r")])]), "the provider's list doesn't have x", [`unlisted x ${origin}`]);
  });
  test("G6, G8 (derived): with the source's answer in the list, and the copy's not, the copy's is unlisted", async () => {
    const { w, key } = await inherited("x", "y");
    differs(await asked(played(w), [page([record("x", key, "r")])]), "the provider's list doesn't have y", [`unlisted y ${idOf(w, "y")}`]);
  });
  test("G5, G6: the source crashed before its answer: the copy's answer names the call, so it isn't open", async () => {
    const { w, key } = await inherited(null, "y"), answer = await asked(played(w), [page([record("y", key, "r")])]);
    assert.equal(answer.verdict, "UNVERIFIED");
    agree(answer);
  });
});

describe("compare: calls that are in one list only", apart, () => {
  test("G5: a call that the provider answered twice", async () => {
    const { run, calls } = plain(), said = await asked(run, [page([record("chatcmpl-1", keyOf(calls[0]!)), record("chatcmpl-2", keyOf(calls[1]!)), record("chatcmpl-again", keyOf(calls[1]!))])]);
    differs(said, "nobody told Forkex of the second answer", [`twice chatcmpl-again ${calls[1]}`]);
    assert.equal(said.found.find(({ kind }) => kind === "twice")!.machine, "mch_a");
    assert.deepEqual([said.calls, said.records], [2, 3]);
  });
  test("G5: two records with each other's key", async () => {
    const { run, calls } = plain(), answer = await asked(run, [page([record("chatcmpl-1", keyOf(calls[1]!)), record("chatcmpl-2", keyOf(calls[0]!))])]);
    differs(answer, "each call has another answer in the other list", [`twice chatcmpl-1 ${calls[1]}`, `twice chatcmpl-2 ${calls[0]}`]);
  });
  test("G8 (derived): another answer than the ledger's, and the ledger's isn't in the list", async () => {
    const { run, calls } = plain(["chatcmpl-1"]), answer = await asked(run, [page([record("chatcmpl-other", keyOf(calls[0]!))])]);
    assert.equal(answer.agrees, false, "it exits 0, and each list has an answer that the other doesn't");
    assert.ok(differing(answer).includes(`twice chatcmpl-other ${calls[0]}`));
  });
  for (const [what, outcome] of [["of which nobody said what came", null], ["that failed", "error"], ["whose answer had no ID that could be read", "ok"]] as const) {
    test(`G5: the provider answered a call ${what}`, async () => {
      const run = new Run(), first = run.call("chatcmpl-1"), call = run.begin();
      if (outcome) run.end(call, null, outcome);
      const answer = await asked(run, [page([record("chatcmpl-1", keyOf(first)), record("chatcmpl-2", keyOf(call))])]);
      differs(answer, "nobody told Forkex of the answer", [`unreported chatcmpl-2 ${call}`]);
      assert.equal(answer.found.find(({ kind }) => kind === "unreported")!.machine, "mch_a");
    });
  }
  for (const [what, key, run] of [
    ["without a key", null, "night"], ["without any metadata of the run's", null, null],
    ["whose key names no call of the run's", (call: string) => keyOf(call.replace(/#\d+$/, "#7")), "night"],
    ["whose key is another run's", () => keyOf("day/mch_a/7ffceb1feb8e2094feeb663f#1"), null],
    ["whose key is only a call's ID", (call: string) => call, "night"],
    ["whose key is cut short", (call: string) => keyOf(call).slice(0, -1), "night"],
    ["whose key has one character too many", (call: string) => `${keyOf(call)}0`, "night"],
    ["whose key is empty", () => "", "night"],
  ] as const) {
    test(`G5: a call ${what}, and that Forkex doesn't know`, async () => {
      const { run: known, calls } = plain(["chatcmpl-1"]);
      const answer = await asked(known, [page([record("chatcmpl-1", keyOf(calls[0]!)), record("chatcmpl-unknown", key?.(calls[0]!) ?? null, run)])]);
      differs(answer, "Forkex doesn't know of the call", ["outside chatcmpl-unknown null"]);
      assert.equal(answer.found.find(({ kind }) => kind === "outside")!.machine, null);
    });
  }
  test("G6: a call with an answer ID that the provider's list doesn't have", async () => {
    const { run, calls } = plain(), answer = await asked(run, [page([record("chatcmpl-1", keyOf(calls[0]!))])]);
    differs(answer, "the provider's list doesn't have the second call", [`unlisted chatcmpl-2 ${calls[1]}`]);
    assert.equal(answer.found.find(({ kind }) => kind === "unlisted")!.machine, "mch_a");
  });
  test("G6: a call of which nobody knows what came, and the list has nothing of it either", async () => {
    const run = new Run(), first = run.call("chatcmpl-1"), call = run.begin(), answer = await asked(run, [page([record("chatcmpl-1", keyOf(first))])]);
    differs(answer, "nobody knows what came of a call", [`open null ${call}`]);
    assert.equal(answer.found.find(({ kind }) => kind === "open")!.machine, "mch_a");
  });
  test("G6, G8 (derived): a call that was answered without an ID that could be read, and that isn't in the list, is no agreement", async () => {
    const run = new Run(), first = run.call("chatcmpl-1");
    run.call(null, "ok");
    assert.equal((await asked(run, [page([record("chatcmpl-1", keyOf(first))])])).agrees, false, "it exits 0, and the provider's list doesn't have a call that it answered");
  });
  test("G5, G8 (derived): one record for two calls with one answer ID is no agreement, with a key and without", async () => {
    const run = new Run(), calls = [run.call("chatcmpl-1"), run.call("chatcmpl-1")];
    run.close();
    assert.equal(run.ledger.report("night").operations.length, 2, "control: the ledger has both");
    for (const key of [null, keyOf(calls[0]!)]) assert.equal((await asked(run, [page([record("chatcmpl-1", key)])])).agrees, false, "it exits 0, and the provider's list has one call of two");
  });
  test("G9: each that isn't the same has its line, and the last one counts them", async () => {
    const run = new Run(), calls = [run.call("chatcmpl-1"), run.call("chatcmpl-2", "ok", "mch_b"), run.begin()];
    const said = await compare(run, [page([record("chatcmpl-1", keyOf(calls[0]!)), record("chatcmpl-unknown")])]);
    assert.equal(said.code, 1);
    assert.equal(said.lines[0], "night: UNVERIFIED, 3 calls. The provider's list has 2.");
    const lines = about(said);
    assert.equal(lines.length, 3, said.out);
    for (const [kind, ...parts] of [["outside", "chatcmpl-unknown"], ["unlisted", "chatcmpl-2", calls[1]!, "mch_b"], ["open", "no answer ID", calls[2]!, "mch_a"]] as const) {
      const line = lines.find((one) => one.trim().startsWith(kind))!;
      for (const part of parts) assert.ok(line.includes(part), `${kind} says ${part}: ${line}`);
      const rest = parts.reduce((text, part) => text.replace(part, ""), line).replace(kind, "");
      assert.ok(rest.trim().split(/\s+/).length >= 4, `and what it means: ${line}`);
    }
    assert.match(said.lines.at(-1)!, /^3 of \d+ differ, see above\.$/);
  });
  test("G8: an empty list agrees with nothing, not even with a run that has no calls", async () => {
    const { run } = plain([]), answer = await asked(run, [page([])]);
    assert.deepEqual([answer.calls, answer.records, answer.agrees], [0, 0, false]);
    const { run: some, calls } = plain(["chatcmpl-1"]);
    differs(await asked(some, [page([])]), "the provider's list is empty", [`unlisted chatcmpl-1 ${calls[0]}`]);
  });
  test("G8 (derived): a run that Forkex has never heard of doesn't agree", async () => {
    assert.equal((await compare(new Run("nobody"), [page([record("chatcmpl-1", null, "nobody")])])).code, 1);
  });
});

describe("compare: pages, and records that are there twice", apart, () => {
  const three = ["chatcmpl-1", "chatcmpl-2", "chatcmpl-3"];
  const pages = (calls: string[], last: boolean) => [page([record(three[0], keyOf(calls[0]!)), record(three[1], keyOf(calls[1]!))], true), page([record(three[2], keyOf(calls[2]!))], last)];
  test("G7: of several pages only the last has to say that there are no more", async () => {
    const { run, calls } = plain(three), answer = await asked(run, pages(calls, false));
    agree(answer);
    assert.deepEqual([answer.records, answer.complete], [3, true]);
  });
  test("G7: when the last page says that there are more, nothing is unlisted or open, and it is no agreement", async () => {
    const { run, calls } = plain(three);
    run.begin();
    for (const list of [pages(calls, true), pages(calls, true).slice(0, 1), [{ ...pages(calls, true)[0]!, has_more: false }, pages(calls, true)[1]!]]) {
      const answer = await asked(run, list);
      assert.equal(answer.complete, false);
      differs(answer, "the list isn't complete", []);
    }
    const said = await compare(run, pages(calls, true));
    assert.equal(said.code, 1);
    assert.doesNotMatch(said.out, /Both lists have the same/);
    assert.ok(said.lines.slice(1).some((line) => /complete|more|page/i.test(line)), `it says why: ${said.out}`);
  });
  test("G7: what an incomplete list shows all the same is still said", async () => {
    const { run, calls } = plain(three);
    differs(await asked(run, [page([record("chatcmpl-1", keyOf(calls[0]!)), record("chatcmpl-again", keyOf(calls[0]!)), record("chatcmpl-unknown")], true)]), "the list isn't complete", [`twice chatcmpl-again ${calls[0]}`, "outside chatcmpl-unknown null"]);
  });
  test("G4: a record that is there twice, on one page or on two, counts once", async () => {
    const { run, calls } = plain(), [one, two] = calls.map((call, index) => record(`chatcmpl-${index + 1}`, keyOf(call)));
    for (const list of [[page([one, two, one])], [page([one, two], true), page([two])]]) {
      const answer = await asked(run, list);
      agree(answer);
      assert.equal(answer.records, 2);
      assert.equal(answer.found.length, 2);
    }
    assert.equal((await asked(run, [page([record("chatcmpl-unknown"), record("chatcmpl-unknown"), one, two])])).found.filter(({ kind }) => kind === "outside").length, 1);
  });
});

describe("compare: what is printed", apart, () => {
  const raw = "id\nsame x\u001b[31m\r\u009b1m", escaped = "id\\nsame x\\u001b[31m\\r\\u009b1m";
  test("G9: an answer ID with line breaks and other control characters stays on its line", async () => {
    const { run, calls } = plain(["chatcmpl-1", `known ${raw}`]), said = await compare(run, [page([record("chatcmpl-1", keyOf(calls[0]!)), record(raw)])]);
    assert.equal(said.code, 1);
    for (const line of said.lines) assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(line), `no control character in ${JSON.stringify(line)}`);
    assert.equal(about(said).length, 2);
    assert.ok(about(said).some((line) => line.includes("outside") && line.includes(escaped)));
    assert.ok(about(said).some((line) => line.includes("unlisted") && line.includes(`known ${escaped}`)));
  });
  test("G10 (derived): --json keeps the values as they are", async () => {
    const { run, calls } = plain([`known ${raw}`]), answer = JSON.parse((await compare(run, [page([record(`known ${raw}`, keyOf(calls[0]!))])], "--json")).out) as Compared;
    assert.deepEqual(answer.found, [{ kind: "same", response: `known ${raw}`, call: calls[0], machine: "mch_a" }]);
  });
  test("G9: with a report that was shortened it says so, and it is no agreement", async () => {
    const run = new Run("night", { problems: 1 }), calls = [run.call("chatcmpl-1"), run.call("chatcmpl-2")];
    for (const call of calls) run.end(call, "another");
    assert.ok(run.ledger.report("night").problems.some(({ kind }) => kind === "more"), "control");
    const list = [page(calls.map((call) => record(run.ledger.report("night").operations.find(({ epoch, seq }) => `${epoch}#${seq}` === call)!.response, keyOf(call))))];
    const answer = await asked(run, list), said = await compare(run, list);
    assert.deepEqual(differing(answer), [], "control: the calls themselves are the same");
    assert.equal(answer.agrees, false, "it exits 0, and the report doesn't say all");
    assert.equal(said.code, 1);
    assert.match(said.out, /short/i);
  });
});

describe("compare: the function below it (G11)", () => {
  const report = (operations: Operation[], carried: Report["carried"] = []): Report => ({ run: "night", verdict: "VERIFIED", count: operations.length, operations, epochs: [], problems: [], machines: [{ machine: "mch_a", from: null, replaces: null }], carried });
  const operation = (seq: number, response: string | null): Operation => ({ epoch: "night/mch_a/7ffc", seq, machine: "mch_a", name: "chat", outcome: "ok", response, from: null });
  const many = 100_000, operations = Array.from({ length: many }, (_, index) => operation(index + 1, `chatcmpl-${index + 1}`));
  const keyed = (index: number): string => keyOf(`night/mch_a/7ffc#${index + 1}`);
  test("G11: it takes the report and the records, and gives what --json prints", async () => {
    const { run, calls } = plain(), compareList = await loadCompareList(), records: Listed[] = [{ id: "chatcmpl-1", key: keyOf(calls[0]!) }, { id: "chatcmpl-unknown", key: null }];
    const printed = await asked(run, [page(records.map(({ id, key }) => record(id, key)))]), said = run.ledger.report("night"), before = JSON.stringify([said, records]);
    assert.deepEqual(JSON.parse(JSON.stringify(compareList(said, records, true))), printed);
    assert.equal(JSON.stringify([said, records]), before, "and leaves both as they were");
    assert.equal(compareList(said, records, false).complete, false);
  });
  for (const [what, said, records, kind] of [
    ["the same calls, by their keys", report(operations), operations.map(({ response }, index) => ({ id: response!, key: keyed(index) })), "same"],
    ["the same calls, by their answer IDs", report(operations), operations.map(({ response }) => ({ id: response!, key: null })), "same"],
    ["records that Forkex doesn't know", report([operation(1, "chatcmpl-1")]), operations.map(({ response }) => ({ id: `other-${response}`, key: null })), "outside"],
    ["many answers to one call", report([operation(1, "chatcmpl-1")]), operations.map(({ response }) => ({ id: `again-${response}`, key: keyed(0) })), "twice"],
    ["answers that copies got to one call", report([operation(1, "chatcmpl-1"), ...operations.slice(1).map((one) => ({ ...one, from: "night/mch_a/7ffc#1" }))], operations.slice(1).map(({ response }) => ({ machine: "mch_b", origin: "night/mch_a/7ffc#1", response: response! }))), operations.map(({ response }) => ({ id: response!, key: keyed(0) })), "same"],
  ] as [string, Report, Listed[], string][]) {
    test(`G11: 100,000 of each take less than 2 s: ${what}`, async () => {
      const compareList = await loadCompareList();
      // The best of three, since a busy computer can hold one of them up.
      let least = Infinity, answer!: Compared;
      for (let time = 0; time < 3 && least >= 2_000; time++) {
        const began = performance.now();
        answer = compareList(said, records, true);
        least = Math.min(least, performance.now() - began);
      }
      assert.ok(least < 2_000, `it took ${Math.round(least)} ms`);
      assert.equal(answer.records, many);
      assert.equal(answer.found.filter((one) => one.kind === kind).length, many);
    });
  }
});
