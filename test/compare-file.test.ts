// G1 to G4 and G12: how `forkex compare RUN --with FILE` is called, which files it takes, and that nothing of the prompts
// and answers in them is ever printed. That last is checked at every call of the command, in compare-of.ts.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { truncateSync } from "node:fs";
import { agree, asked, command, compare, endAll, host, keyOf, page, plain, record, write } from "./compare-of.ts";

after(endAll);
const apart = { concurrency: 4 };
const { run, calls } = plain();
const one = record("chatcmpl-1", keyOf(calls[0]!)), two = record("chatcmpl-2", keyOf(calls[1]!));
/** It exits 2, says why, and prints no answer. */
async function refuses(list: string, place?: RegExp): Promise<void> {
  for (const more of [[], ["--json"]]) {
    const said = await compare(run, list, ...more);
    assert.equal(said.code, 2, `it exits ${said.code}: ${said.out.slice(0, 200)}`);
    assert.equal(said.out, "", "it answers nothing");
    assert.match(said.err, /\S/);
    assert.doesNotMatch(said.err, /^usage:|\n\s+at /, "it is no wrong call, and no crash");
    if (place) assert.match(said.err, place, `it says where: ${said.err}`);
  }
}

describe("compare: how it is called", apart, () => {
  for (const [what, args] of [
    ["without a run", ["compare", "--with", "FILE"]], ["without --with", ["compare", "night"]], ["with --with and no file", ["compare", "night", "--with"]],
    ["with one word too many", ["compare", "night", "day", "--with", "FILE"]], ["with an option it doesn't know", ["compare", "night", "--with", "FILE", "--at-least"]],
    ["with nothing", ["compare"]],
  ] as const) {
    test(`G1: ${what} it exits 2 and says how to call it`, async () => {
      const { url, heard } = await host(run.ledger), file = write(JSON.stringify(page([one, two])));
      const said = await command(args.map((arg) => (arg === "FILE" ? file : arg)), url);
      assert.equal(said.code, 2);
      assert.match(said.err, /forkex compare RUN --with FILE/);
      assert.equal(said.out, "");
      assert.deepEqual(heard, []);
    });
  }
  test("G1: --service names the service, and wins over FORKEX_SERVICE", async () => {
    const { url } = await host(run.ledger), other = await host(plain(["another"]).run.ledger), file = write(JSON.stringify(page([one, two])));
    // The command of these tests can reach the port in the variable only, so the other one has to be allowed too.
    const allow = `import { allow } from ${JSON.stringify(new URL("only-fake.ts", import.meta.url).href)}; allow(${new URL(url).port});`;
    const said = await command(["compare", "night", "--with", file, "--service", url], other.url, { NODE_OPTIONS: `--import data:text/javascript,${encodeURIComponent(allow)}` });
    assert.equal(said.code, 0, said.err);
    assert.deepEqual(other.heard, []);
    assert.equal((await command(["compare", "night", "--with", file], other.url)).code, 1, "control: the other service has another run of that name");
  });
  test("G1: a collector gets its token, as with forkex report, and it is not printed", async () => {
    const { url, heard } = await host(run.ledger), token = "token_of_the_test_9876543210", file = write(JSON.stringify(page([one, two])));
    const said = await command(["compare", "night", "--with", file], url, { FORKEX_COLLECT_TOKEN: token });
    assert.equal(said.code, 0, said.err);
    assert.ok(heard.length > 0 && heard.every((asked) => asked.includes(`Bearer ${token}`)));
    assert.ok(!(said.out + said.err).includes(token), "the token is printed");
  });
  test("G1: when the service can't be reached it exits 2, and says nothing of the lists", async () => {
    const said = await command(["compare", "night", "--with", write(JSON.stringify(page([one, two])))], "http://127.0.0.1:9");
    assert.equal(said.code, 2);
    assert.equal(said.out, "");
    assert.match(said.err, /\/forkex\/report/, "it has asked for the report");
  });
  test("G1 (derived): a run whose name begins with a hyphen", async () => {
    const night = plain(["chatcmpl-1"], "-night"), { url } = await host(night.run.ledger);
    const said = await command(["compare", "--with", write(JSON.stringify(page([record("chatcmpl-1", keyOf(night.calls[0]!), "-night")]))), "--", "-night"], url);
    assert.equal(said.code, 0, said.err);
  });
});

describe("compare: the files it takes", apart, () => {
  const first = page([one], true), last = page([two]);
  for (const [what, content] of [
    ["one page over many lines", JSON.stringify(page([one, two]), null, 2)],
    ["one page on a line, and a line break", `${JSON.stringify(page([one, two]))}\n`],
    ["two pages, one on each line", `${JSON.stringify(first)}\n${JSON.stringify(last)}\n`],
    ["two pages right after each other", JSON.stringify(first) + JSON.stringify(last)],
    ["two pages over many lines, with empty ones between", `\n${JSON.stringify(first, null, 2)}\r\n\r\n\t${JSON.stringify(last, null, 2)}\n\n`],
    ["an empty page at the end", `${JSON.stringify(page([one, two], true))}\n${JSON.stringify(page([]))}`],
  ] as const) {
    test(`G2: ${what}`, async () => agree(await asked(run, write(content))));
  }
  test("G2 (derived): a list of which only the fields that are read were kept", async () => {
    agree(await asked(run, write(JSON.stringify({ data: calls.map((call, index) => ({ id: `chatcmpl-${index + 1}`, metadata: { run: "night", forkex: keyOf(call) } })), has_more: false }))));
  });
  test("G12: a file of 64 MiB is taken (derived), and one that is a byte longer is not", async () => {
    const text = JSON.stringify(page([one, two])), full = Buffer.alloc(64 * 2 ** 20, " ");
    full.write(text);
    agree(await asked(run, write(full)));
    await refuses(write(Buffer.concat([full, Buffer.from("\n")])), /64/);
  });
  test("G12 (derived): a much longer file is refused for its length, whatever is in it", async () => {
    const file = write("PROMPTCANARY");
    truncateSync(file, 3 * 2 ** 30);
    await refuses(file, /64/);
  });
});

describe("compare: the files it refuses", apart, () => {
  const text = JSON.stringify(page([one, two]));
  for (const [what, content] of [
    ["an empty file", ""], ["a file of spaces and line breaks", " \n\r\n\t"],
    ["what the provider answers when it refuses", JSON.stringify({ error: { message: "PROMPTCANARY", type: "invalid_request_error", code: null } })],
    ["a list of records without the page around it", JSON.stringify([one, two])], ["records, one on each line", `${JSON.stringify(one)}\n${JSON.stringify(two)}`],
    ["a text", JSON.stringify("PROMPTCANARY")], ["null", "null"], ["a number", "7"],
    ["a page whose data is no array", JSON.stringify({ ...page([]), data: { PROMPTCANARY: one } })], ["a page whose data is null", JSON.stringify({ ...page([]), data: null })],
    ["a page that ends in the middle", text.slice(0, text.indexOf("ANSWERCANARY") + 15)], ["a page with its last bracket missing", text.slice(0, -1)],
    ["a page that is broken right after a prompt", text.replace("PROMPTCANARY", "PROMPTCANARY\" PROMPTCANARY")],
    ["a text that begins like a prompt", "PROMPTCANARY: hello"], ["something after the last page", `${text}\nPROMPTCANARY`], ["something between two pages", `${text},${text}`],
    ["a second page that isn't one", `${text}\n{"PROMPTCANARY": "ANSWERCANARY"}`],
  ] as const) {
    test(`G3: ${what}`, () => refuses(write(content)));
  }
  for (const [what, more] of [["says nothing of more pages", undefined], ["says of more pages what is neither yes nor no", "PROMPTCANARY"]] as const) {
    test(`G3 (derived): a page that ${what}`, () => refuses(write(JSON.stringify({ ...page([one, two]), has_more: more }))));
  }
  for (const [what, id] of [["no ID", undefined], ["a number as its ID", 7_654_321], ["null as its ID", null], ["an object as its ID", { PROMPTCANARY: "ANSWERCANARY" }], ["an empty ID (derived)", ""]] as const) {
    test(`G3: a record with ${what}, and it says which record`, () => refuses(write(JSON.stringify(page([one, two, record(id)]))), /\d/));
  }
  for (const [what, broken] of [["null", null], ["a text", "PROMPTCANARY"], ["a list", ["PROMPTCANARY"]]] as const) {
    test(`G3: ${what} in place of a record`, () => refuses(write(JSON.stringify(page([one, broken]))), /\d/));
  }
  for (const [what, metadata] of [["metadata that is a text", "METACANARY"], ["a key that is no text", { run: "night", forkex: { METACANARY: "METACANARY" } }], ["the run's name as something else than a text", { run: ["METACANARY"] }]] as const) {
    test(`G3 (derived): a record with ${what}`, () => refuses(write(JSON.stringify(page([one, two, record("chatcmpl-3", null, null, { metadata })]))), /\d/));
  }
  for (const [what, more] of [["with a key", keyOf("METACANARY/mch_a/7ffc#1")], ["without one", null], ["with the key of a call of this run", keyOf(calls[0]!)]] as const) {
    test(`G3: a record of another run, ${what}, and it doesn't print that one's name (derived)`, () => refuses(write(JSON.stringify(page([one, two, record("chatcmpl-3", more, "METACANARY")]))), /\d/));
  }
  test("G3: a record of another run on the second page", () => refuses(write(`${JSON.stringify(page([one, two], true))}\n${JSON.stringify(page([record("chatcmpl-3", null, "METACANARY")]))}`), /\d/));
  for (const [what, list] of [["on one page", [page([one, record("chatcmpl-1", keyOf(calls[1]!))])]], ["on two", [page([one, two], true), page([record("chatcmpl-1", keyOf(calls[1]!))])]]] as const) {
    test(`G4: one ID with two keys, ${what}`, () => refuses(write(list.map((each) => JSON.stringify(each)).join("\n"))));
  }
  test("G2 (derived): a file that isn't there, and a folder", async () => {
    await refuses("/nowhere/at/all.json", /all\.json/);
    await refuses("/");
  });
});
