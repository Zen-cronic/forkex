// LI5 and LI7: what the cluster told, beside what was declared.
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadLineage, type Kind, type Origin } from "./lineage-of.ts";

type Declared = { machine: string; from: string | null };
const of = async (origins: Origin[], declared: Declared[]) => {
  const { compare } = await loadLineage(), found = compare(origins, declared);
  assert.equal(new Set(found.map(({ machine }) => machine)).size, found.length, "one line for each machine");
  return new Map(found.map((one) => [one.machine, one]));
};
const kinds = async (origins: Origin[], declared: Declared[]): Promise<Record<string, Kind>> => Object.fromEntries([...await of(origins, declared)].map(([machine, { kind }]) => [machine, kind]));
const source: Origin = { machine: "mch_a", from: null }, fork: Origin = { machine: "mch_b", from: "mch_a", point: "pnt_1" };

test("LI5: what was declared as it is, is the same", async () => {
  assert.deepEqual(await kinds([source, fork], [{ machine: "mch_a", from: null }, { machine: "mch_b", from: "mch_a" }]), { mch_a: "same", mch_b: "same" });
});

test("LI5: another source than the declared one differs, and both are named", async () => {
  const found = (await of([fork], [{ machine: "mch_b", from: "mch_c" }])).get("mch_b")!;
  assert.equal(found.kind, "differs");
  assert.match(found.detail, /mch_a/);
  assert.match(found.detail, /mch_c/);
});

test("LI5: a fork declared as made anew differs, and so does a machine made anew that was declared as a fork", async () => {
  const found = await of([source, fork], [{ machine: "mch_a", from: "mch_c" }, { machine: "mch_b", from: null }]);
  assert.deepEqual([found.get("mch_a")?.kind, found.get("mch_b")?.kind], ["differs", "differs"]);
  assert.match(found.get("mch_a")!.detail, /mch_c/);
  assert.match(found.get("mch_b")!.detail, /mch_a/);
});

test("LI5: a fork that nobody declared is undeclared, and so is a fork of that fork", async () => {
  const found = await of([fork, { machine: "mch_c", from: "mch_b", point: "pnt_2" }], [{ machine: "mch_a", from: null }]);
  assert.deepEqual([found.get("mch_b")?.kind, found.get("mch_c")?.kind], ["undeclared", "undeclared"]);
  assert.match(found.get("mch_b")!.detail, /mch_a/, "it says of which machine");
});

const forkOf = (from: string, machine: string): Origin => ({ machine, from, point: `pnt_of_${from}` });

test("LI5: a fork of machines that nobody declared is left out, also through several forks", async () => {
  const others = [{ machine: "mch_x", from: null } as Origin, forkOf("mch_x", "mch_y"), forkOf("mch_y", "mch_z"), forkOf("mch_gone", "mch_w")];
  for (const origins of [[source, fork, ...others], [...others.toReversed(), fork, source]]) {
    assert.deepEqual(await kinds(origins, [{ machine: "mch_a", from: null }, { machine: "mch_b", from: "mch_a" }]), { mch_a: "same", mch_b: "same" });
  }
});

test("LI5: a fork that descends from a declared machine is undeclared, however many undeclared ones are between, in any order", async () => {
  const line = [fork, forkOf("mch_b", "mch_c"), forkOf("mch_c", "mch_d")], declared = [{ machine: "mch_a", from: null }];
  for (const origins of [[source, ...line], [...line.toReversed(), source], line]) {
    const found = await of(origins, declared);
    for (const { machine } of line) assert.equal(found.get(machine)?.kind, "undeclared", machine);
    for (const [machine, from] of [["mch_c", "mch_b"], ["mch_d", "mch_c"]] as const) assert.ok(found.get(machine)!.detail.includes(from), `it says of which machine ${machine} is`);
  }
});

test("LI5: a declared fork after an undeclared one is the same, and the one between is still undeclared", async () => {
  assert.deepEqual(await kinds([source, fork, forkOf("mch_b", "mch_c")], [{ machine: "mch_a", from: null }, { machine: "mch_c", from: "mch_b" }]), { mch_a: "same", mch_b: "undeclared", mch_c: "same" });
});

test("LI3, LI5 (derived): a fork of a machine whose own origin is unknown is not said to be of this run", async () => {
  const found = await kinds([source, { machine: "mch_y", unknown: "asked too late" }, forkOf("mch_y", "mch_z")], [{ machine: "mch_a", from: null }]);
  assert.equal(found["mch_y"], "unknown");
  assert.ok([undefined, "unknown"].includes(found["mch_z"]), `it is ${found["mch_z"]}`);
});

test("LI5 (derived): origins that go round in a circle do not keep it from ending", async () => {
  assert.deepEqual(await kinds([source, forkOf("mch_y", "mch_x"), forkOf("mch_x", "mch_y"), forkOf("mch_z", "mch_z")], [{ machine: "mch_a", from: null }]), { mch_a: "same" });
});

test("LI5: an origin that is unknown is listed as unknown with its reason, declared or not", async () => {
  const unknown = (machine: string): Origin => ({ machine, unknown: `${machine} was asked for too late` });
  const found = await of([unknown("mch_a"), unknown("mch_b"), unknown("mch_z")], [{ machine: "mch_a", from: null }, { machine: "mch_b", from: "mch_a" }]);
  for (const machine of ["mch_a", "mch_b", "mch_z"]) {
    assert.equal(found.get(machine)?.kind, "unknown", machine);
    assert.ok(found.get(machine)!.detail.includes("too late"), machine);
  }
});

test("LI4, LI5 (derived): a declared machine that was never told of is unknown, as one made in a gap is", async () => {
  assert.deepEqual(await kinds([source], [{ machine: "mch_a", from: null }, { machine: "mch_b", from: "mch_a" }]), { mch_a: "same", mch_b: "unknown" });
  assert.deepEqual(await kinds([], [{ machine: "mch_a", from: null }]), { mch_a: "unknown" });
});

test("LI5 (derived): a machine made anew that nobody declared is no fork, so it is not held against the run", async () => {
  const found = await of([source, { machine: "mch_y", from: null }], [{ machine: "mch_a", from: null }]);
  assert.equal(found.get("mch_a")?.kind, "same");
  assert.ok(!["undeclared", "differs"].includes(found.get("mch_y")?.kind ?? ""), `it is ${found.get("mch_y")?.kind}`);
});

test("LI3, LI5 (derived): two origins for one machine that contradict each other confirm nothing", async () => {
  const against: Origin = { machine: "mch_b", from: "mch_c", point: "pnt_2" }, declared = [{ machine: "mch_b", from: "mch_a" }];
  for (const origins of [[fork, against], [against, fork]]) assert.notEqual((await kinds(origins, declared))["mch_b"], "same");
});

test("LI5 (derived): nothing told and nothing declared is nothing to list", async () => {
  assert.deepEqual(await kinds([], []), {});
});
