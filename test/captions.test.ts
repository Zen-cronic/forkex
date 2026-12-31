// The README's pictures: their words for screen readers come from the recorded runs, and the lines under them are written by hand.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, ".."), readme = readFileSync(join(root, "README.md"), "utf8");
const script = "../site/images.mjs", { described } = await import(script) as { described: (readme: string) => string };

test("the words for screen readers are what the recordings give, and writing them leaves the README as it is", () => {
  assert.equal(described(readme), readme);
});

test("only the words for screen readers are written, and never what is under a picture", () => {
  const stale = readme.replace(/!\[[^\]]+\]/g, "![old words]");
  assert.ok(stale.split("![old words]").length > 5, "control: there are pictures");
  assert.equal(described(stale), readme);
  const other = readme.replace(/(\]\(docs\/images\/\w+\.png\)\n)\n[^\n]+/g, "$1\n## Another heading");
  assert.notEqual(other, readme);
  assert.equal(described(other), other);
});

/** A file of the one recorded run whose name begins so. */
const file = (folder: string, start: string, name: string): string => {
  const at = join(root, "evidence", folder), runs = readdirSync(at).filter((run) => new RegExp(`^${start}-[0-9a-f]{6}$`).test(run));
  assert.equal(runs.length, 1, start);
  return readFileSync(join(at, runs[0]!, name), "utf8");
};
const json = (...at: [string, string, string]): any => JSON.parse(file(...at));

test("each number in a line under a picture is the one in the recorded runs", () => {
  const twice = ["2026-12-30-rollbacks", "forkex-between-rollback-twice-0"] as const;
  const served = file(...twice, "receipts.jsonl").trim().split("\n").map((line) => JSON.parse(line) as { id: string; at: string }).sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).map(({ id }) => id);
  const undone = (json(...twice, "undone.json").undone.undone as { response: string }[]).map(({ response }) => served.indexOf(response) + 1).sort();
  const forked = ["before", "between", "after"].flatMap((when) => (json("2026-12-30-local", `stock-${when}-2`, "manifest.json").machines as { done: { answers: string[] } }[]).map(({ done }, _, { length }) => `${done.answers.length} ${length}`));
  const [each] = new Set(forked);
  assert.equal(new Set(forked).size, 1, "the three runs behind one picture have as many calls and machines");
  const asked = new Set((json("2026-12-30-local", "forkex-inflight-2", "ledger.json").problems as { detail: string }[]).map(({ detail }) => /#(\d+)/.exec(detail)![1]!));
  const recorded: Record<string, string> = { rollback: undone.join(" "), trace: each!, unsure: [...asked].join(" ") };

  const lines = [...readme.matchAll(/\]\(docs\/images\/(\w+)\.png\)\n\n([^\n]+)/g)].map(([, picture, line]) => [picture, line!.match(/\d+/g)?.join(" ")] as const);
  assert.equal(lines.length, 6);
  // A number under another picture needs its recording here.
  assert.deepEqual(Object.fromEntries(lines.filter(([, numbers]) => numbers !== undefined)), recorded);
});
