// LW6 and LW7: the checker and the negative control on recorded runs over several workers. These were made with the fake
// control plane, by the same program that records the real ones.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digests, seal } from "../src/live/seal.ts";
import { brief, table, verify, wrong } from "../src/verify.ts";

const root = new URL("..", import.meta.url).pathname, base = join(root, "test/several-runs");
const scratch = mkdtempSync(join(tmpdir(), "forkex-verify-workers-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const runs = Object.fromEntries(readdirSync(base).map((name) => [/^forkex-between-workers-(\w+)-/.exec(name)![1]!, join(base, name)]));
/** A copy of a recorded run with one file changed, and its manifest made to fit, so that only what the file says can give it away. */
let copies = 0;
function changed(what: string, file: string, change: (value: any) => void): string | undefined {
  const copy = join(scratch, `${copies++}`), path = join(copy, file);
  cpSync(runs[what]!, copy, { recursive: true });
  const value = JSON.parse(readFileSync(path, "utf8"));
  change(value);
  writeFileSync(path, JSON.stringify(value));
  seal(copy);
  return wrong(verify(copy));
}

test("each recorded run is right, and the table for a terminal says what it was", () => {
  assert.deepEqual(Object.keys(runs).sort(), ["cut", "move", "spread"]);
  const rows = Object.values(runs).map(verify);
  assert.deepEqual(rows.map(wrong), [undefined, undefined, undefined]);
  for (const line of brief(rows).split("\n")) assert.ok(line.length <= 100);
  for (const said of ["copies on other workers", "moved during a call", "a worker lost its power"]) assert.ok(brief(rows).includes(said));
});

test("the negative control passes on them, and every break of a journal is tried and noticed", () => {
  const { status, stdout } = spawnSync(process.execPath, ["--no-warnings", join(root, "scripts/tamper.ts"), base], { encoding: "utf8" });
  assert.equal(status, 0, stdout);
  assert.doesNotMatch(stdout, /MISSED/);
  for (const what of ["one entry of a worker's journal removed", "one entry changed: another answer", "one entry changed: another machine", "one entry given to another worker's journal", "a declared machine taken out"]) assert.ok(stdout.includes(`- noticed: ${what} (`), `${what}\n${stdout}`);
});

test("without any one of its entries, no run is right", () => {
  for (const [what, directory] of Object.entries(runs)) {
    const { entries } = JSON.parse(readFileSync(join(directory, "entries.json"), "utf8")) as { entries: unknown[] };
    for (const at of entries.keys()) assert.ok(changed(what, "entries.json", (recording) => recording.entries.splice(at, 1)), `${what} without entry ${at}`);
  }
});

test("a run says so when it was not what its case must be", () => {
  const cases: [string, string, (value: any) => void, RegExp][] = [
    ["cut", "manifest.json", (it) => { it.cut.namedMs = 10_001; }, /named 10001 ms after the cut/],
    ["cut", "manifest.json", (it) => { it.machines[2].again.marker = it.machines[2].last.marker; }, /nothing shows that the program on worker-1 began anew/],
    ["cut", "dark.json", (it) => { it.report.count--; }, /dark\.json is not what the recorded entries give/],
    ["cut", "ledger.json", (it) => { it.verdict = "VERIFIED"; }, /ledger\.json is not what the recorded entries give/],
    ["move", "manifest.json", (it) => { it.machines[0].on = ["worker-1"]; }, /machines are not those of its case/],
    ["move", "manifest.json", (it) => { it.moved.calling = []; }, /nothing shows that a call was under way/],
    ["move", "manifest.json", (it) => { it.moved.marker = "another"; }, /the same process after the move/],
    ["spread", "manifest.json", (it) => { it.workers.names = ["worker-0", "worker-0", "worker-1"]; }, /the workers are not those of its case/],
    ["spread", "manifest.json", (it) => { it.workers.what = "constructor"; }, /the manifest does not say which/],
    ["spread", "manifest.json", (it) => { it.cleanupFailures = ["a disk"]; }, /was not removed/],
  ];
  for (const [what, file, change, said] of cases) assert.match(changed(what, file, change) ?? "nothing is wrong", said);
});

test("the table says what the lost power cost where the numbers can't match, and NO MATCH only where something is wrong (SW7)", () => {
  const cells = (row: ReturnType<typeof verify>): string[] => table([row]).split("\n")[2]!.split(" | ").slice(9, 11);
  const cut = verify(runs["cut"]!);
  assert.deepEqual(cells(cut), [`${cut.repaired} of 8, ${8 - cut.repaired} lost with the worker's power`, "8 of 8, one answer lost"]);
  for (const what of ["spread", "move"]) assert.deepEqual(cells(verify(runs[what]!)), ["match", "match"]);
  const copy = join(scratch, "one-receipt-more");
  cpSync(runs["cut"]!, copy, { recursive: true });
  writeFileSync(join(copy, "receipts.jsonl"), `${readFileSync(join(copy, "receipts.jsonl"), "utf8")}{"id":"msg_more"}\n`);
  seal(copy);
  assert.deepEqual(cells(verify(copy)), ["NO MATCH", "NO MATCH"]);
});

const copyOf = (what: string): string => {
  const copy = join(scratch, `${copies++}`);
  cpSync(runs[what]!, copy, { recursive: true });
  return copy;
};
type Entry = { journal: string; n: number; at: number; path: string; body: string };

test("a recording with one field of one entry changed is wrong, whichever it is (Y1)", () => {
  for (const what of Object.keys(runs)) {
    const { entries } = JSON.parse(readFileSync(join(runs[what]!, "entries.json"), "utf8")) as { entries: Entry[] };
    for (const [at, { body }] of entries.entries()) {
      const copy = copyOf(what), file = join(copy, "entries.json"), said = JSON.parse(body) as Record<string, unknown>;
      for (const field of Object.keys(said)) {
        const recording = JSON.parse(readFileSync(join(runs[what]!, "entries.json"), "utf8")) as { entries: Entry[] };
        recording.entries[at]!.body = JSON.stringify({ ...said, [field]: "changed" });
        writeFileSync(file, JSON.stringify(recording, null, 1) + "\n");
        assert.throws(() => verify(copy), /entries\.json is not as it was recorded/, `${what}, entry ${at}, ${field}`);
      }
    }
  }
});

test("each file of a recording is held against the manifest: changed by a byte, missing, added, or not named at all (Y1)", () => {
  for (const what of Object.keys(runs)) for (const file of Object.keys(digests(runs[what]!))) {
    const changed = copyOf(what), missing = copyOf(what);
    writeFileSync(join(changed, file), `${readFileSync(join(changed, file), "utf8")}\n`);
    assert.throws(() => verify(changed), new RegExp(`${file.replace(".", "\\.")} is not as it was recorded`));
    rmSync(join(missing, file));
    assert.throws(() => verify(missing), new RegExp(`${file.replace(".", "\\.")} is missing`));
  }
  const added = copyOf("cut"), unnamed = copyOf("move"), manifest = join(unnamed, "manifest.json");
  writeFileSync(join(added, "more.json"), "{}");
  assert.throws(() => verify(added), /the manifest does not name more\.json/);
  const { files: _, ...rest } = JSON.parse(readFileSync(manifest, "utf8"));
  writeFileSync(manifest, JSON.stringify(rest));
  assert.throws(() => verify(unnamed), /the manifest has no SHA-256 of the recording's files/);
});

test("two entries with one position are an error, in either order and also when they are the same (Y1)", () => {
  for (const what of Object.keys(runs)) for (const [at, change] of [[0, { body: "{}" }], [1, {}]] as const) for (const first of [true, false]) {
    assert.match(changed(what, "entries.json", ({ entries }) => {
      const at_ = entries.findIndex(({ path }: Entry) => path === "/forkex/settle") + at, more = { ...entries[at_], ...change };
      entries.splice(first ? at_ : at_ + 1, 0, more);
    }) ?? "nothing is wrong", /two entries are number \d+ of the journal \w{8}/);
  }
});

test("a position that no journal can have is an error, and is refused before anything is made from it (Y6)", () => {
  const cases: [(recording: any) => void, RegExp][] = [
    [({ entries }) => { entries[0].n = 0; }, /an entry has the number 0/],
    [({ entries }) => { entries[0].n = 1.5; }, /an entry has the number 1\.5/],
    [({ entries }) => { entries[0].n = "1"; }, /an entry has the number "1"/],
    [({ entries, journals }) => { entries[0].n = journals.find(({ journal }: Entry) => journal === entries[0].journal).through + 1; }, /goes up to \d+, and has an entry \d+/],
    [({ entries }) => { entries[0].journal = "nowhere"; }, /an entry is of the journal nowhere, which is not listed/],
    [({ journals }) => { journals[0].through = -1; }, /goes up to -1/],
    [({ journals }) => { journals[0].through = 2 ** 60; }, /goes up to 1152921504606847000/],
    [({ journals }) => { journals.push(journals[0]); }, /is listed twice/],
  ];
  for (const [change, said] of cases) assert.match(changed("spread", "entries.json", change) ?? "nothing is wrong", said);
});

test("the negative control changes one field of each kind of entry, and says so (Y1)", () => {
  const { stdout } = spawnSync(process.execPath, ["--no-warnings", join(root, "scripts/tamper.ts"), base], { encoding: "utf8" });
  for (const [kind, field] of [["claim", "input"], ["claim", "nonce"], ["settle", "nonce"], ["settle", "response"], ["present", "granted"]]) assert.ok(stdout.includes(`- noticed: an entry of ${kind} with another ${field} (3 run(s))`), `${kind} ${field}\n${stdout}`);
  for (const what of ["a second entry with the number of the first", "the same entry twice"]) assert.ok(stdout.includes(`- noticed: ${what} (3 run(s))`), what);
});
