// LI1 to LI4, LI6 and LI7: which machine came from which, as the cluster's own stream tells it. A wrong origin is the worst
// that can happen, so whatever is in doubt has to come out as unknown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { settle } from "./clock.ts";
import { assertUnknown, captured, created, fresh, gap, Hand, loadLineage, other, watching, type Happened, type Origin, type Seen } from "./lineage-of.ts";

/** In which order machines are told is not promised. */
const byName = <One extends { machine: string }>(told: readonly One[]): One[] => [...told].sort((one, other) => (one.machine < other.machine ? -1 : 1));

test("LI1, LI3: a machine made from a point came from the machine the point was taken of", async () => {
  const set = await watching(), { cluster } = set;
  assert.deepEqual(cluster.opened, [null], "it starts at what happens now");
  cluster.answers.set("mch_b", fresh("mch_b", "pnt_1"));
  await cluster.say(captured("1", "pnt_1", "mch_a"), other("2"), created("3", "mch_b"));
  assert.deepEqual(set.told, [{ machine: "mch_b", from: "mch_a", point: "pnt_1" }]);
  await set.stop();
});

test("LI3: a machine that starts from no point, and has not begun, was made anew", async () => {
  const set = await watching();
  set.cluster.answers.set("mch_a", fresh("mch_a", null));
  await set.cluster.say(created("1", "mch_a"));
  assert.deepEqual(set.told, [{ machine: "mch_a", from: null }]);
  await set.stop();
});

test("LI1: each point keeps its own machine, also points of one machine and points of a fork", async () => {
  const set = await watching(), { cluster } = set;
  for (const [machine, point] of [["mch_b", "pnt_1"], ["mch_c", "pnt_2"], ["mch_d", "pnt_3"], ["mch_e", "pnt_1"]] as const) cluster.answers.set(machine, fresh(machine, point));
  await cluster.say(captured("1", "pnt_1", "mch_a"), captured("2", "pnt_2", "mch_a"), created("3", "mch_b"), captured("4", "pnt_3", "mch_b"), created("5", "mch_c"), created("6", "mch_d"), created("7", "mch_e"));
  for (const [machine, from, point] of [["mch_b", "mch_a", "pnt_1"], ["mch_c", "mch_a", "pnt_2"], ["mch_d", "mch_b", "pnt_3"], ["mch_e", "mch_a", "pnt_1"]] as const) assert.deepEqual(set.of(machine), { machine, from, point });
  await set.stop();
});

test("LI2: it asks for a machine as soon as it is made, and does not wait for the answer about another", async () => {
  const set = await watching(), { cluster } = set;
  cluster.hold = true;
  await cluster.say(captured("1", "pnt_1", "mch_a"), created("2", "mch_b"));
  assert.deepEqual([cluster.asked, set.clock.now], [["mch_b"], 0], "no time has passed");
  await cluster.say(created("3", "mch_c"), captured("4", "pnt_2", "mch_a"), created("5", "mch_d"));
  assert.deepEqual(cluster.asked, ["mch_b", "mch_c", "mch_d"]);
  await cluster.reply("mch_d", fresh("mch_d", "pnt_2"));
  await cluster.reply("mch_c", fresh("mch_c", "pnt_1"));
  await cluster.reply("mch_b", fresh("mch_b", "pnt_1"));
  assert.deepEqual(byName(set.told), [{ machine: "mch_b", from: "mch_a", point: "pnt_1" }, { machine: "mch_c", from: "mch_a", point: "pnt_1" }, { machine: "mch_d", from: "mch_a", point: "pnt_2" }]);
  await set.stop();
});

test("LI2: twenty forks at once are all asked for at once", async () => {
  const set = await watching(), { cluster } = set, forks = Array.from({ length: 20 }, (_, nth) => `mch_fork${nth}`);
  cluster.hold = true;
  await cluster.say(captured("1", "pnt_1", "mch_a"), ...forks.map((fork, nth) => created(String(nth + 2), fork)));
  assert.deepEqual(cluster.asked, forks);
  for (const fork of forks.toReversed()) await cluster.reply(fork, fresh(fork, "pnt_1"));
  for (const fork of forks) assert.deepEqual(set.of(fork), { machine: fork, from: "mch_a", point: "pnt_1" });
  await set.stop();
});

const doubtful: [string, Seen | undefined | Error][] = [
  ["is gone when it is asked for", undefined],
  ["cannot be asked for", new Error("unavailable")],
  // The point is no longer in the answer, so this is not a machine made anew.
  ["has begun, and names no point any more", { id: "mch_b", from: null, begun: true }],
  ["comes from a point that nobody saw taken", fresh("mch_b", "pnt_9")],
];
for (const [what, reply] of doubtful) test(`LI3: a machine that ${what} is unknown`, async () => {
  const set = await watching(), { cluster } = set;
  cluster.answers.set("mch_b", reply);
  await cluster.say(captured("1", "pnt_1", "mch_a"), created("2", "mch_b"));
  await set.clock.pass(60_000);
  assertUnknown(set.of("mch_b"));
  // One that cannot be told does not stop the next.
  cluster.answers.set("mch_c", fresh("mch_c", "pnt_1"));
  await cluster.say(created("3", "mch_c"));
  assert.deepEqual(set.of("mch_c"), { machine: "mch_c", from: "mch_a", point: "pnt_1" });
  await set.stop();
});

const contradictory: [string, Seen][] = [
  ["names a point, though the machine has begun", { id: "mch_b", from: "pnt_1", begun: true }],
  ["is about another machine", fresh("mch_z", "pnt_1")],
];
for (const [what, reply] of contradictory) test(`LI3 (derived): an answer that ${what} is not relied on`, async () => {
  const set = await watching(), { cluster } = set;
  cluster.answers.set("mch_b", reply);
  await cluster.say(captured("1", "pnt_1", "mch_a"), created("2", "mch_b"));
  await set.clock.pass(60_000);
  assertUnknown(set.of("mch_b"));
  assert.equal(set.of("mch_z"), undefined, "nothing is said of a machine that was not made");
  await set.stop();
});

test("LI3 (derived): a point that two machines are named for is of neither", async () => {
  const set = await watching(), { cluster } = set;
  cluster.answers.set("mch_c", fresh("mch_c", "pnt_1"));
  await cluster.say(captured("1", "pnt_1", "mch_a"), captured("2", "pnt_1", "mch_b"), created("3", "mch_c"));
  assertUnknown(set.of("mch_c"));
  await set.stop();
});

test("LI3 (derived): a capture that comes only after the machine, or while it is asked for, gives no wrong origin", async () => {
  for (const when of ["before the answer", "after the answer"]) {
    const set = await watching(), { cluster } = set;
    cluster.hold = true;
    await cluster.say(created("1", "mch_b"));
    if (when === "before the answer") await cluster.say(captured("2", "pnt_1", "mch_a"));
    await cluster.reply("mch_b", fresh("mch_b", "pnt_1"));
    if (when === "after the answer") await cluster.say(captured("2", "pnt_1", "mch_a"));
    const origin = set.of("mch_b");
    if (origin && "from" in origin) assert.deepEqual(origin, { machine: "mch_b", from: "mch_a", point: "pnt_1" }, when);
    else assertUnknown(origin, when);
    await set.stop();
  }
});

for (const [how, error] of [["ends", undefined], ["breaks off", new Error("the connection was reset")]] as const) test(`LI4: when the stream ${how}, it goes on after the last thing it saw`, async () => {
  const set = await watching(), { cluster } = set;
  cluster.answers.set("mch_b", fresh("mch_b", "pnt_1"));
  cluster.answers.set("mch_c", fresh("mch_c", "pnt_1"));
  // The places are the cluster's own words for them. As text, 10 comes before 9.
  await cluster.say(captured("9", "pnt_1", "mch_a"), created("10", "mch_b"));
  await cluster.lose(error);
  await set.again();
  assert.deepEqual(cluster.opened, [null, "10"]);
  await cluster.say(other("11"));
  await cluster.lose(error);
  await set.again();
  assert.deepEqual(cluster.opened, [null, "10", "11"]);
  await cluster.say(created("12", "mch_c"));
  assert.deepEqual(byName(set.told), [{ machine: "mch_b", from: "mch_a", point: "pnt_1" }, { machine: "mch_c", from: "mch_a", point: "pnt_1" }]);
  assert.equal(set.ended, "no");
  await set.stop();
});

test("LI4: while the cluster is away it keeps its place, and does not ask without pause", async () => {
  const set = await watching(), { cluster } = set;
  await cluster.say(captured("5", "pnt_1", "mch_a"));
  cluster.refusals.push(...Array.from({ length: 6 }, () => new Error("unavailable")));
  await cluster.lose(new Error("unavailable"));
  assert.ok(cluster.opened.length <= 3, `${cluster.opened.length - 1} openings before any time had passed`);
  await set.again(8);
  assert.deepEqual(cluster.opened, [null, ...Array.from({ length: 7 }, () => "5")]);
  assert.ok(set.clock.asked.filter((ms) => ms > 0).length >= 4, "it waits between them");
  cluster.answers.set("mch_b", fresh("mch_b", "pnt_1"));
  await cluster.say(created("6", "mch_b"));
  assert.deepEqual(set.told, [{ machine: "mch_b", from: "mch_a", point: "pnt_1" }]);
  await set.stop();
});

test("LI4: what the stream repeats is not told again, also when the answer would now be another", async () => {
  const set = await watching(), { cluster } = set;
  cluster.answers.set("mch_b", fresh("mch_b", "pnt_1"));
  const before: Happened[] = [captured("1", "pnt_1", "mch_a"), created("2", "mch_b")];
  await cluster.say(...before, ...before);
  cluster.answers.set("mch_b", { id: "mch_b", from: null, begun: true });
  await cluster.lose();
  await set.again();
  await cluster.say(...before);
  await set.clock.pass(10_000);
  assert.deepEqual(set.told, [{ machine: "mch_b", from: "mch_a", point: "pnt_1" }]);
  await set.stop();
});

test("LI4: a point taken in a gap was not seen, so a machine made from it is unknown", async () => {
  const set = await watching(), { cluster } = set;
  await cluster.say(captured("1", "pnt_1", "mch_a"));
  await cluster.lose();
  await set.again();
  cluster.answers.set("mch_b", fresh("mch_b", "pnt_2"));
  cluster.answers.set("mch_c", fresh("mch_c", "pnt_3"));
  await cluster.say(gap("40"), created("41", "mch_b"), captured("42", "pnt_3", "mch_a"), created("43", "mch_c"));
  assertUnknown(set.of("mch_b"));
  assert.deepEqual(set.of("mch_c"), { machine: "mch_c", from: "mch_a", point: "pnt_3" }, "what is seen after the gap counts again");
  await cluster.lose();
  await set.again();
  assert.equal(cluster.opened.at(-1), "43");
  await set.stop();
});

test("LI4 (derived): with a gap as the last thing it saw, it goes on after the gap", async () => {
  const set = await watching(), { cluster } = set;
  await cluster.say(captured("1", "pnt_1", "mch_a"));
  await cluster.lose();
  await set.again();
  await cluster.say(gap("40"));
  await cluster.lose();
  await set.again();
  assert.deepEqual(cluster.opened, [null, "1", "40"]);
  await set.stop();
});

test("LI4: an answer that is still on its way when the stream is lost gives no wrong origin, and is told once", async () => {
  const set = await watching(), { cluster } = set;
  cluster.hold = true;
  await cluster.say(captured("1", "pnt_1", "mch_a"), created("2", "mch_b"));
  await cluster.lose(new Error("reset"));
  await set.again();
  await cluster.say(gap("9"), created("10", "mch_c"));
  await cluster.reply("mch_b", fresh("mch_b", "pnt_1"));
  await cluster.reply("mch_c", { id: "mch_c", from: null, begun: true });
  const origin = set.of("mch_b");
  if (origin && "from" in origin) assert.deepEqual(origin, { machine: "mch_b", from: "mch_a", point: "pnt_1" });
  else assertUnknown(origin);
  assertUnknown(set.of("mch_c"));
  await set.stop();
});

test("LI1 (derived): it ends when it is stopped, also with an answer or a new connection outstanding", async () => {
  for (const what of ["the stream is open", "an answer is on its way", "it waits to connect again"]) {
    const set = await watching(), { cluster } = set;
    cluster.hold = true;
    await cluster.say(captured("1", "pnt_1", "mch_a"), created("2", "mch_b"));
    if (what !== "an answer is on its way") await cluster.reply("mch_b", fresh("mch_b", "pnt_1"));
    if (what === "it waits to connect again") { cluster.refusals.push(...Array.from({ length: 9 }, () => new Error("unavailable"))); await cluster.lose(new Error("unavailable")); }
    await set.stop();
    assert.equal(set.ended, "yes", what);
    assert.ok(cluster.signals.at(-1)!.aborted, `${what}: the stream is let go`);
    const openings = cluster.opened.length;
    await set.clock.pass(60_000);
    assert.equal(cluster.opened.length, openings, what);
  }
});

test("LI6 (derived): the reason for an unknown does not repeat the cluster's error, which may hold the key", async () => {
  const key = "vx_key_0123456789", set = await watching(), { cluster } = set;
  cluster.answers.set("mch_b", new Error(`authorization: Bearer ${key} was refused`));
  await cluster.say(captured("1", "pnt_1", "mch_a"), created("2", "mch_b"));
  await cluster.lose(new Error(`Bearer ${key} was refused`));
  await set.clock.pass(60_000);
  await set.stop();
  assertUnknown(set.of("mch_b"));
  assert.ok(!JSON.stringify(set.told).includes(key), "an origin has the key");
  assert.equal(set.ended, "yes");
});

test("LI7: the labels a machine carries over prove nothing", async () => {
  const set = await watching(), { cluster } = set;
  const labels = { "forkex.run": "nightly", "forkex.fork": "fork-1", "forkex.source": "mch_z", "forkex.point": "pnt_1" };
  const answer = (id: string, over: Partial<Seen>): void => { cluster.answers.set(id, { ...fresh(id, null), ...over, labels } as Seen); };
  answer("mch_b", { from: null, begun: true });
  answer("mch_c", { from: "pnt_9" });
  answer("mch_d", { from: "pnt_1" });
  answer("mch_e", {});
  await cluster.say(captured("1", "pnt_1", "mch_a"), ...["mch_b", "mch_c", "mch_d", "mch_e"].map((id, nth) => created(String(nth + 2), id)));
  assertUnknown(set.of("mch_b"));
  assertUnknown(set.of("mch_c"));
  assert.deepEqual([set.of("mch_d"), set.of("mch_e")], [{ machine: "mch_d", from: "mch_a", point: "pnt_1" }, { machine: "mch_e", from: null }]);
  await set.stop();
});

/** What the cluster knows, and a stream of it that is lost, repeats itself and, if `gaps`, forgets. */
async function played(seed: number, gaps: boolean): Promise<{ right: number; unknown: number }> {
  let state = seed * 7919 + (gaps ? 1 : 0);
  const under = (n: number): number => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return Math.floor((state / 2 ** 32) * n); };
  const truth = new Map<string, { point: string | null; from: string | null }>(), begun = new Set<string>(["mch_0"]), gone = new Set<string>(), points = new Map<string, string>();
  const log: Happened[] = [], standing = ["mch_0"];
  // What a fair watcher could know: it was asked in time, by a stream that forgot nothing.
  const known = new Set<string>(), delivered = new Set<string>();
  const set = await watching(), { cluster } = set;
  cluster.hold = true;
  let cursor = 0, furthest = 0, last: string | null = null, forgot = false;
  const happen = (what: { captured: { point: string; of: string } } | { created: string } | { other: string }): void => { log.push({ at: String(log.length + 1), ...what }); };
  const deliver = async (): Promise<void> => {
    if (cursor >= log.length) return;
    const event = log[cursor++]!;
    last = event.at;
    furthest = Math.max(furthest, cursor);
    if ("created" in event) delivered.add(event.created);
    await cluster.say(event);
  };
  const seen = new Map<string, Seen | undefined>();
  /** The cluster looks the machine up, and its answer is on the way. */
  const look = (id: string): void => {
    if (seen.has(id)) return;
    seen.set(id, gone.has(id) ? undefined : { id, from: begun.has(id) ? null : truth.get(id)!.point, begun: begun.has(id) });
    if (!gone.has(id) && !begun.has(id) && !forgot) known.add(id);
  };
  const answer = async (id: string): Promise<void> => { look(id); await cluster.reply(id, under(12) === 0 ? (known.delete(id), new Error("unavailable")) : seen.get(id)); };
  const reconnect = async (): Promise<void> => {
    // An answer may be given up while time passes.
    for (const id of cluster.held.keys()) known.delete(id);
    await set.again();
    const from = cluster.opened.at(-1)!;
    // While old events are repeated, both the last one and the furthest one are where it was.
    assert.ok(from === last || (last !== null && from === String(furthest)), `seed ${seed}: it goes on after ${from}, and saw ${last}`);
    // With nothing seen yet it can only begin at what happens now, and misses what came before.
    if (from === null) { cursor = log.length; forgot = true; return; }
    cursor = Number(from);
    if (gaps && cursor < log.length && under(2)) {
      cursor += 1 + under(log.length - cursor);
      furthest = Math.max(furthest, cursor);
      last = String(cursor);
      forgot = true;
      await cluster.say(gap(last));
    } else cursor = Math.max(0, cursor - under(4));
  };
  for (let step = 0; step < 60; step++) {
    const machine = standing[under(standing.length)]!, held = [...cluster.held.keys()], what = under(20);
    if (what < 3) { const point = `pnt_${points.size + 1}`; points.set(point, machine); happen({ captured: { point, of: machine } }); }
    else if (what < 7) {
      const all = [...points.keys()], point = all.length > 0 && under(5) ? all[under(all.length)]! : null, id = `mch_${truth.size + 1}`;
      truth.set(id, { point, from: point === null ? null : points.get(point)! });
      standing.push(id);
      happen({ created: id });
    } else if (what === 7) { begun.add(machine); happen({ other: "machine_phase" }); }
    else if (what === 8 && standing.length > 1 && machine !== "mch_0") { gone.add(machine); standing.splice(standing.indexOf(machine), 1); happen({ other: "machine_removed" }); }
    else if (what < 14) await deliver();
    else if (what === 14 && held.length > 0) look(held[under(held.length)]!);
    else if (what < 18 && held.length > 0) await answer(held[under(held.length)]!);
    else if (what === 18) { await cluster.lose(under(2) ? new Error("reset") : undefined); await reconnect(); }
  }
  while (cursor < log.length) await deliver();
  for (const id of [...cluster.held.keys()]) await answer(id);
  await set.clock.pass(60_000);
  for (const id of [...cluster.held.keys()]) await answer(id);
  await set.stop();
  let right = 0, unknown = 0;
  assert.deepEqual(set.told.map(({ machine }) => machine).sort(), [...delivered].sort(), `seed ${seed}: each machine that was seen is told once`);
  for (const origin of set.told) {
    const { point, from } = truth.get(origin.machine)!;
    if ("unknown" in origin) {
      unknown++;
      assert.ok(gaps || !known.has(origin.machine), `seed ${seed}: ${origin.machine} could be known`);
      assertUnknown(origin);
    } else {
      right++;
      const expected: Origin = from === null ? { machine: origin.machine, from: null } : { machine: origin.machine, from, point: point! };
      assert.deepEqual(origin, expected, `seed ${seed}: a wrong origin`);
    }
  }
  return { right, unknown };
}
for (const gaps of [false, true]) test(`LI2 to LI4: in random histories ${gaps ? "whose stream has gaps" : "whose stream is lost and repeats itself"}, no origin is wrong${gaps ? "" : " and none is missed that could be known"}`, async () => {
  await loadLineage();
  let right = 0, unknown = 0;
  for (let seed = 1; seed <= 250; seed++) { const one = await played(seed, gaps); right += one.right; unknown += one.unknown; }
  await settle();
  assert.ok(right > 100 && unknown > 100, `control: ${right} right and ${unknown} unknown`);
});
