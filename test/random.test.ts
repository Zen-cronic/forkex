import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compare } from "../scripts/random.ts";

const machine = (times: string, draws: string): { times: string[]; draws: string[] } => ({ times: times.split(" "), draws: draws.split(" ") });

test("draws after the clocks part are after the capture, and a repeat among them counts", () => {
  assert.deepEqual(compare([machine("1 2 3", "a b x"), machine("1 2 4", "a c y"), machine("1 2 5", "a d x")]), { sharedBeforeCapture: 2, boundaryShared: false, drawnAfter: 3, repeatedAfter: 1 });
});
test("a draw the capture may have cut through is reported, not passed over", () => {
  assert.equal(compare([machine("1 2 3", "a b x"), machine("1 2 4", "a b y")]).boundaryShared, true);
});
test("a recording that merely ends sooner has not parted", () => {
  for (const pair of [["1 2", "1 2 3"], ["1 2 3", "1 2"]] as const) assert.throws(() => compare(pair.map((times) => machine(times, "a b c"))), /shows nothing/);
});
test("readings that never part show nothing, and neither do readings with nothing in common", () => {
  for (const other of ["1 2 3", "9 8 7"]) assert.throws(() => compare([machine("1 2 3", "a b c"), machine(other, "a b c")]), /shows nothing/);
});

const sources = ["bytes", "int", "kernel", "mathRandom", "otelSpanId", "otelTraceId", "uuid", "uuidUncached", "webcrypto"];
test("the recorded runs hold what the feasibility notes say of them", () => {
  const root = join(import.meta.dirname, ".."), folder = "evidence/2026-12-30-random";
  const files = readdirSync(join(root, folder)).sort();
  assert.deepEqual(files, ["1.json", "2.json", "3.json", "4.json", "5.json", "6.json"]);
  const runs = files.map((file) => JSON.parse(readFileSync(join(root, folder, file), "utf8")) as { kernel: ReturnType<typeof compare>; drawn: { source: string; values: string[] }[] });
  runs.forEach(({ drawn }, index) => assert.deepEqual(drawn.map(({ source }) => source).sort(), sources, `${files[index]}: each source once`));
  for (const { drawn } of runs) for (const { source, values } of drawn) {
    assert.equal(values.length, 3, source);
    assert.equal(new Set(values).size, source === "kernel" ? 3 : 1, `${source}: only the kernel's values differ between the machines`);
  }
  const drawnAfter = runs.reduce((sum, { kernel }) => sum + kernel.drawnAfter, 0);
  assert.deepEqual(runs.map(({ kernel }) => kernel.repeatedAfter), [0, 0, 0, 0, 0, 0]);
  const notes = readFileSync(join(root, "docs/FEASIBILITY.md"), "utf8");
  for (const said of [folder, `In 6 runs they drew ${drawnAfter.toLocaleString("en-US")} values`, `shared in ${runs.filter(({ kernel }) => kernel.boundaryShared).length} of the 6 runs`]) assert.ok(notes.includes(said), said);
});
