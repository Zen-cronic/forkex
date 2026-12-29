import assert from "node:assert/strict";
import { test } from "node:test";
import { compare } from "../scripts/random.ts";

const machine = (times: string, draws: string): { times: string[]; draws: string[] } => ({ times: times.split(" "), draws: draws.split(" ") });

test("draws after the clocks part are after the capture, and a repeat among them counts", () => {
  assert.deepEqual(compare([machine("1 2 3", "a b x"), machine("1 2 4", "a c y"), machine("1 2 5", "a d x")]), { sharedBeforeCapture: 2, boundaryShared: false, drawnAfter: 3, repeatedAfter: 1 });
});
test("a draw the capture may have cut through is reported, not passed over", () => {
  assert.equal(compare([machine("1 2 3", "a b x"), machine("1 2 4", "a b y")]).boundaryShared, true);
});
test("readings that never part show nothing, and neither do readings with nothing in common", () => {
  for (const other of ["1 2 3", "9 8 7"]) assert.throws(() => compare([machine("1 2 3", "a b c"), machine(other, "a b c")]), /shows nothing/);
});
