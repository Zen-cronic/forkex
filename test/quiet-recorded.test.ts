// The recorded pairs with and without a quiet point: what `npm run replay` says of them, that it notices a change, and that
// nothing is lost or given away by the way they are kept.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAll } from "../src/live/quiet-check.ts";
import { pack, unpacked } from "../src/live/quiet-pack.ts";

const root = join(import.meta.dirname, ".."), evidence = join(root, "evidence/2027-01-01-quiet"), files = ["plan.json", "quiet.jsonl", "refused.jsonl", "without.jsonl"];
const scratch = mkdtempSync(join(tmpdir(), "forkex-recorded-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const command = (...given: string[]): { status: number | null; stdout: string; stderr: string } => spawnSync(process.execPath, ["--no-warnings", join(root, "src/live/quiet-check.ts"), ...given], { encoding: "utf8" });

test("the 201 recordings are as they must be, and the replay says so without the words that the README counts", () => {
  const { status, stdout } = command(evidence, "--brief");
  assert.equal(status, 0, stdout);
  assert.match(stdout, /Without `quiet`: 100 runs played, 0 void, 0 that got no point\n {2}VERIFIED 0, UNVERIFIED 100, and 100 of those for `uncertain`\n {2}the count was right in 100, the point was saved during a call in 100/);
  assert.match(stdout, /With `quiet`: 100 runs played, 0 void, 0 that got no point\n {2}VERIFIED 100, UNVERIFIED 0, and 0 of those for `uncertain`\n {2}the count was right in 100, the point was saved during a call in 0/);
  assert.match(stdout, /held back for longer, until the point was saved: 2\.60 s in the median and 6\.49 s at the longest/);
  assert.match(stdout, /With FORKEX_QUIET=0: every quiet point was refused, nothing was saved or made/);
  assert.match(stdout, /All 201 recordings are as they must be\.\n$/);
  assert.doesNotMatch(stdout, /0 wrong|^\|/m);
  const whole = command(evidence);
  assert.match(whole.stdout, /^\| 100 \| a rollback \| UNVERIFIED \(uncertain\) \| 5, right \| VERIFIED \| 5, right \| 2\.79 \| 2\.97 \| 4\.10 \|$/m);
  assert.match(whole.stdout, /201 recordings checked, 0 wrong\n$/);
});

let copies = 0;
const changes: [string, string, (text: string) => string, RegExp][] = [
  ["a run that is missing", "quiet.jsonl", (text) => text.replace(/^.*"run":"7-quiet".*\n/m, ""), /WRONG pair 7, quiet: it was not played/],
  ["a receipt that is missing", "quiet.jsonl", (text) => text.replace(/("receipts\.jsonl":\[)\{.*?\}\},/, "$1"), /WRONG 1-quiet: receipts\.jsonl is not as it was recorded/],
  ["another verdict", "without.jsonl", (text) => text.replace("\"verdict\":\"UNVERIFIED\"", "\"verdict\":\"VERIFIED\""), /WRONG 1-without: ledger\.json is not as it was recorded/],
  ["a run under the number of another", "quiet.jsonl", (text) => text.replace("\"run\":\"1-quiet\"", "\"run\":\"101-quiet\""), /WRONG pair 1, quiet/],
  ["a run that failed in the switched-off case", "refused.jsonl", (text) => text.replace("\"outcome\":\"completed\"", "\"outcome\":\"failed\"").replace(/"copies":0/, "\"copies\":1"), /With FORKEX_QUIET=0: void/],
];
for (const [what, file, change, said] of changes) {
  test(`it notices ${what}`, () => {
    const folder = join(scratch, String(++copies)), path = join(folder, file);
    cpSync(evidence, folder, { recursive: true });
    const text = readFileSync(path, "utf8"), changed = change(text);
    assert.notEqual(changed, text, "control: something is changed");
    writeFileSync(path, changed);
    const { status, stdout } = command(folder, "--brief");
    assert.equal(status, 1, stdout);
    assert.match(stdout, said);
    assert.doesNotMatch(stdout, /All 201/);
  });
}
test("a run that is there twice, and a name that leads out of the folder, are refused", () => {
  for (const change of [(text: string) => text + text.slice(0, text.indexOf("\n") + 1), (text: string) => text.replace("\"run\":\"1-quiet\"", "\"run\":\"../1-quiet\""), (text: string) => text.replace("\"ledger.json\":", "\"../ledger.json\":")]) {
    const folder = join(scratch, String(++copies));
    cpSync(evidence, folder, { recursive: true });
    writeFileSync(join(folder, "quiet.jsonl"), change(readFileSync(join(folder, "quiet.jsonl"), "utf8")));
    assert.equal(command(folder).status, 1);
  }
});
test("unpacked and packed again, each file is the same, and the unpacked folder gives the same answer and is removed", () => {
  const again = join(scratch, "again");
  let copy = "";
  const text = unpacked(evidence, (folder) => {
    copy = folder;
    assert.equal(readdirSync(folder).length, 202);
    pack(folder, again);
    return checkAll(folder).text;
  });
  assert.equal(existsSync(copy), false);
  assert.deepEqual(readdirSync(again).sort(), files);
  for (const file of files) assert.ok(readFileSync(join(again, file)).equals(readFileSync(join(evidence, file))), file);
  assert.equal(`${text}\n`, command(evidence).stdout);
});
test("the recordings have no key, no path and no address but those that Virtax gives to machines", () => {
  for (const file of files) {
    const text = readFileSync(join(evidence, file), "utf8");
    assert.doesNotMatch(text, /\bsk-|bearer|token|\/(home|Users|root|tmp|var)\/|@/i, file);
    for (const [address] of text.matchAll(/\b\d+\.\d+\.\d+\.\d+\b/g)) assert.match(address, /^10\.64\.0\.\d+$/);
  }
});
