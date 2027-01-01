// What the other tests of `forkex watch --check` leave open: random histories of a cluster, in which a control node starts
// again, streams break or lose something, things go on happening while it is looked at once more, and machines are started,
// removed or wrongly declared. Then what one answer alone can't prove.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { clusterOf } from "../src/lineage/virtax.ts";
import { checked, compare, watch, type Origin } from "../src/lineage/watch.ts";
import { answered, Command, endAll, following, honest, key, made, nap, took, well, within } from "./watch-check-of.ts";

after(endAll);
type Raw = Record<string, any>;
type Wire = Parameters<typeof clusterOf>[0];
const names = (what: string, payload: Raw): Raw => ({ what, [what]: payload });

/** A cluster with one control node, whose log is in its memory. */
class World {
  log: Raw[] = [];
  /** Counts on over a new start, so that a stream knows what it has told. */
  #told = 0;
  #place = 100;
  isDown = false;
  latency = 0;
  /** Where an answer breaks off, as a part of what it would have. It may be in the middle of a place. */
  part = (): number => 1;
  /** The machines that were told of, by a stream or in an answer. */
  readonly named = new Set<string>();
  readonly #streams = new Set<() => void>();
  readonly points = new Map<string, string>();
  readonly machines = new Map<string, { from: string | null; state: "new" | "ran" | "gone" }>();
  /** Which machine each was made from. */
  readonly truth = new Map<string, string | null>();
  /** Where each was made, and the last place that a stream told. */
  readonly places = new Map<string, number>();
  toldUpTo = 0;

  /** What happens with the next thing, at the same place. */
  #waiting: Raw[] = [];
  /** `isLost` leaves one out of the streams, as when one goes on at another control node. */
  say(events: Raw[], isLost: () => boolean, waits = false): void {
    this.#waiting.push(...events);
    if (waits || this.#waiting.length === 0) return;
    const all = this.#waiting;
    [this.#waiting, this.#place] = [[], this.#place + 1 + all.length % 2];
    for (const { machine_created: made } of all) if (made) this.places.set(made.machine, this.#place);
    if (this.isDown) return;
    for (const event of all) this.log.push({ at: this.#place, number: this.#told++, isLost: isLost(), ...event });
    this.#wake();
  }
  #wake(): void { for (const wake of this.#streams) wake(); }
  #cuts = 0;
  cut(): void { this.#cuts++; this.#wake(); }
  fall(): void { [this.isDown, this.log] = [true, []]; this.cut(); }

  readonly wire: Wire = {
    unary: async (service, _name, request) => {
      await nap(1);
      if (this.isDown) throw new Error("down");
      if (service === "Point") {
        const of = this.points.get(request["point"]);
        if (of === undefined) throw new Error("no such point");
        return { id: request["point"], of };
      }
      const id = request["machine"], { from, state } = this.machines.get(id) ?? { from: null, state: "gone" };
      if (state === "gone") throw Object.assign(new Error("gone"), { failure: { code: "no-such-machine" } });
      return { id, wanted: "PHASE_RUNNING", ...(state === "ran" ? { phase: "PHASE_RUNNING" } : { phase: "PHASE_STOPPED", ...(from === null ? {} : { from }) }) };
    },
    stream: (_service, _name, { after: from, machine }) => this.#past(Number(from), machine),
    follow: async (_service, _name, { after: from }, options) => {
      if (this.isDown) throw new Error("down");
      let next = from === undefined ? this.#told : this.log.find(({ at }) => from === 0 || at > from)?.["number"] ?? this.#told;
      const world = this, cuts = this.#cuts;
      return (async function* () {
        for (;;) {
          const ready = world.log.filter(({ number, isLost }) => number >= next && !isLost);
          next = world.#told;
          for (const event of ready) {
            world.toldUpTo = Math.max(world.toldUpTo, event["at"]);
            world.named.add(event["machine_created"]?.machine);
            yield event;
          }
          if (options?.signal?.aborted || world.#cuts !== cuts) return;
          // Something happened while it told the last.
          if (next < world.#told) continue;
          await new Promise<void>((resolve) => {
            const done = (): void => { world.#streams.delete(done); resolve(); };
            world.#streams.add(done);
            options?.signal?.addEventListener("abort", done, { once: true });
          });
        }
      })();
    },
  };
  async *#past(from: number, machine?: string): AsyncGenerator<Raw> {
    if (this.isDown) throw new Error("down");
    const all = this.log.filter((event) => (from === 0 || event["at"] > from) && (machine === undefined || event[event["what"]]["machine"] === machine));
    for (const event of machine === undefined ? all.slice(0, Math.ceil(all.length * this.part())) : all) {
      if (machine === undefined) this.named.add(event["machine_created"]?.machine);
      yield event;
    }
    // Its last events are here before it is over.
    await nap(this.latency);
  }
}

/** A random history, and what the check says of it. */
async function play(seed: number, isCalm: boolean): Promise<{ isWell: boolean; isAll: boolean; wrong: string[] }> {
  let state = seed;
  const random = (): number => {
    state = state + 0x6d2b79f5 | 0;
    let mixed = Math.imul(state ^ state >>> 15, 1 | state);
    mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed;
    return ((mixed ^ mixed >>> 14) >>> 0) / 2 ** 32;
  };
  const one = <Item>(all: readonly Item[]): Item => all[Math.floor(random() * all.length)]!;
  const loses = isCalm || random() < 0.5 ? 0 : 0.2, say = (...events: Raw[]): void => world.say(events, () => random() < loses, random() < 0.4);
  const world = new World(), declared = new Map<string, string | null>(), origins: Origin[] = [], following = new AbortController(), lies = !isCalm && random() < 0.5;
  const stands = Promise.withResolvers<void>(), cluster = clusterOf(world.wire, { log: () => {}, over: () => {}, stands: stands.resolve });
  const running = watch(cluster, (origin) => void origins.push(origin), { signal: following.signal, asking: AbortSignal.timeout(5_000), takenOf: cluster.takenOf, wait: () => nap(1 + random() * 8) });
  await stands.promise;
  const make = (point: string | null, isOurs: boolean): void => {
    const machine = `m${world.truth.size}`, source = point === null ? null : world.points.get(point)!;
    world.truth.set(machine, source);
    world.machines.set(machine, { from: point, state: isCalm || random() < 0.9 ? "new" : one(["ran", "gone"] as const) });
    if (isOurs) declared.set(machine, lies && random() < 0.1 ? one([null, ...world.truth.keys()].filter((name) => name !== machine)) : source);
    say(names("machine_created", { machine }), ...(random() < 0.3 ? [names("changed", { id: machine })] : []));
  };
  make(null, true);
  const goOn = async (steps: number): Promise<void> => { for (let left = steps; left > 0; left--) await step(); };
  const step = async (): Promise<void> => {
    const chance = random(), machine = one([...world.truth.keys()]), its = world.machines.get(machine)!, points = [...world.points.keys()];
    if (chance < 0.3) {
      const point = `p${world.points.size}`;
      world.points.set(point, machine);
      say(names("point_captured", { point, of: machine }));
    } else if (chance < 0.65 && points.length > 0) {
      const point = one(points);
      make(point, declared.has(world.points.get(point)!) && !(lies && random() < 0.15));
    } else if (chance < 0.7) make(null, false);
    else if (isCalm) await nap(1);
    else if (chance < 0.75) its.state = "ran";
    else if (chance < 0.78) { its.state = "gone"; say(names("machine_removed", { machine })); }
    else if (chance < 0.86) world.cut();
    else if (chance < 0.9) { world.fall(); if (random() < 0.5) await nap(random() * 10); make(points.length ? one(points) : null, false); world.isDown = false; }
    else if (chance < 0.94 && points.length > 0) make(one(points), false);
    // Its log is full and lets go of the oldest, also in the middle of a place.
    else if (chance < 0.96) world.log.splice(0, 1 + random() * 4);
    if (random() < 0.6) await nap(random() * 6);
  };
  await goOn(3 + random() * 12);
  world.say([], () => false);
  // In place of the 2 seconds for which the command goes on watching.
  await nap(20);
  world.latency = random() * 15;
  if (!isCalm && random() < 0.5) world.part = () => (random() < 0.5 ? 1 : random());
  const meanwhile = async (): Promise<void> => {
    if (random() < 0.5) await goOn(random() * 12);
    if (isCalm || random() < 0.5) return;
    // The control node starts again between two answers, and a copy is made before its log begins.
    say(names("changed", { id: "m0" }));
    await nap(random() * world.latency);
    world.fall();
    make(one([null, ...world.points.keys()]), false);
    world.isDown = false;
    await goOn(1 + random() * 3);
  };
  let upTo = 0;
  const [isWhole] = await Promise.all([cluster.isWhole(() => { upTo = world.toldUpTo; following.abort(); }), meanwhile()]);
  await running;
  const { isWell } = checked(origins, { machines: [...declared].map(([machine, from]) => ({ machine, from, replaces: null })), problems: [] }, isWhole);
  const ofTheRun = (machine: string | null | undefined): boolean => machine != null && (declared.has(machine) || ofTheRun(world.truth.get(machine)));
  // What was made after the last thing it heard is made after the check. At that very place only Virtax could say more: it
  // writes all of a place at once, and gives it whole, and here answers break off all the same.
  const placeOf = (machine: string): number => world.places.get(machine) ?? Infinity;
  const isOver = (machine: string): boolean => placeOf(machine) > upTo || (placeOf(machine) === upTo && !world.named.has(machine));
  return { isWell, isAll: [...world.truth.keys()].every((machine) => placeOf(machine) <= upTo), wrong: [...world.truth].filter(([machine, from]) => !isOver(machine) && (declared.has(machine) ? declared.get(machine) !== from : ofTheRun(from))).map(([machine]) => machine) };
}

test("in random histories it never finds a run well that has a copy nobody declared, or a wrong origin", async () => {
  const count = Number(process.env["CHECKS"] ?? 400), from = Number(process.env["SEED"] ?? 1);
  let well = 0, wrong = 0;
  for (let at = 0; at < count; at += 400) {
    await Promise.all(Array.from({ length: Math.min(400, count - at) }, async (_, index) => {
      const seed = from + at + index, isCalm = seed % 4 === 0, said = await play(seed, isCalm);
      assert.ok(!said.isWell || said.wrong.length === 0, `seed ${seed}: it is well, and wrong are ${said.wrong.join(", ")}`);
      if (isCalm && said.isAll) assert.ok(said.isWell, `seed ${seed}: nothing went wrong, and it isn't well`);
      well += Number(said.isWell);
      wrong += Number(said.wrong.length > 0);
    }));
  }
  if (process.env["CHECKS"]) console.log(`${count} histories: ${well} well, ${wrong} with something wrong`);
  assert.ok(well > count / 6 && wrong > count / 10, `control: ${well} well, ${wrong} with something wrong`);
});

/** Follows a cluster that tells of a machine at each of these places, and asks whether the record is whole. 20.1 is another machine at place 20. `answer` gives those of each answer, and may let more be told before it is over. */
async function judged(told: number[], answer: (nth: number, tell: (place: number) => void) => number[], kind = "machine_created"): Promise<{ isWhole: boolean | undefined; asked: number; heard: string[]; took: number }> {
  const at = (place: number): Raw => ({ at: Math.floor(place), ...names(kind, { machine: `m${place}` }) }), stop = new AbortController(), ready = [...told], heard: string[] = [];
  let asked = 0, wake = (): void => {};
  const tell = (place: number): void => { ready.push(place); wake(); };
  const cluster = clusterOf({
    unary: async (_service, _name, { machine }) => ({ id: machine, phase: "PHASE_STOPPED", from: "p" }),
    stream: async function* () {
      yield* answer(++asked, tell).map(at);
      await nap(5);
    },
    // What it has already is given out also after the end.
    follow: async (_service, _name, _request, options) => (async function* () {
      for (;;) {
        while (ready.length > 0) yield at(ready.shift()!);
        if (options!.signal!.aborted) return;
        await new Promise<void>((resolve) => { wake = resolve; options!.signal!.addEventListener("abort", () => resolve(), { once: true }); });
      }
    })(),
  }, { log: () => {}, over: () => {} });
  const running = watch(cluster, ({ machine }) => void heard.push(machine), { signal: stop.signal });
  assert.ok(await within(() => ready.length === 0));
  await nap(20);
  const since = performance.now(), isWhole = await cluster.isWhole(() => { stop.abort(); tell(1_000); });
  await running;
  return { isWhole, asked, heard, took: performance.now() - since };
}
const moves = (nth: number, tell: (place: number) => void): void => { if (nth === 1) tell(30); };
for (const [what, told, answer, isWhole] of [
  ["the answer has all that was heard", [10, 20], () => [10, 20], true],
  ["the answer has less than was heard, from a control node that lags behind", [10, 20, 30], () => [10, 20], false],
  ["something is heard before the answer is over, and a later answer has it", [10], (nth, tell) => { moves(nth, tell); return nth === 1 ? [10] : [10, 30]; }, true],
  ["something is heard before the answer is over, and no answer has it", [10], (nth, tell) => { moves(nth, tell); return [10]; }, false],
  ["only the later answer names a copy from before what was heard meanwhile", [10], (nth, tell) => { moves(nth, tell); return nth === 1 ? [10] : [10, 20, 30]; }, false],
  ["the control node started again between two answers", [10], (nth, tell) => { moves(nth, tell); return nth === 1 ? [10] : [30]; }, false],
  ["something is heard during each answer, and the one after has it", [10], (nth, tell) => { if (nth < 20) tell(10 + nth); return nth === 1 ? [10] : [8 + nth, 9 + nth].slice(0, nth > 20 ? 1 : 2); }, true],
  ["the next answer lacks one of several at the last place", [10, 20, 20.1], (nth, tell) => { moves(nth, tell); return nth === 1 ? [10, 20, 20.1] : [20, 30]; }, false],
  ["the next answer lacks the first of several at the last place", [10, 20, 20.1], (nth, tell) => { moves(nth, tell); return nth === 1 ? [10, 20, 20.1] : [20.1, 30]; }, false],
  ["an answer broke off in the middle of a place, and the next one has the rest", [10, 20, 20.1], (nth) => (nth === 1 ? [10, 20] : [20, 20.1]), true],
  ["every answer breaks off in the middle of a place", [10, 20, 20.1], (nth) => (nth === 1 ? [10, 20] : [20]), false],
  ["the next answer has one more at the last place, which was heard too", [10, 20], (nth, tell) => { if (nth === 1) tell(20.1); moves(nth, tell); return nth === 1 ? [10, 20] : [20, 20.1, 30]; }, true],
  ["the next answer has one more at the last place, which nobody heard of", [10, 20], (nth, tell) => { moves(nth, tell); return nth === 1 ? [10, 20] : [20, 20.1, 30]; }, false],
  ["the answer lacks something from the middle that was heard", [10, 20, 30], () => [10, 30], false],
] as [string, number[], (nth: number, tell: (place: number) => void) => number[], boolean][]) {
  test(`F4: ${isWhole ? "whole" : "a gap"}: ${what}`, async () => {
    const said = await judged(told, answer);
    assert.equal(said.isWhole, isWhole);
    assert.ok(!said.heard.includes("m1000"), "it heard something after it was judged, and nobody compared that");
  });
}
for (const [what, heard, answers, isWhole] of [
  ["50,000 events were heard, and the answer has them all", 50_000, 50_000, true],
  ["more than 50,000 were heard, and the answer has exactly the first 50,000", 50_001, 50_000, false],
  ["more than 50,000 were heard, whatever the answer has", 50_001, 50_001, false],
] as const) {
  test(`F4: ${isWhole ? "whole" : "a gap"}: ${what}`, async () => {
    const places = Array.from({ length: heard }, (_, index) => index + 1);
    assert.equal((await judged(places, () => places.slice(0, answers), "changed")).isWhole, isWhole);
  });
}
test("F4: on a cluster that never goes quiet it ends in time, with a gap", async () => {
  const { isWhole, asked, took } = await judged([10], (nth, tell) => { tell(10 + nth); return nth === 1 ? [10] : [8 + nth, 9 + nth]; });
  assert.equal(isWhole, false);
  assert.ok(asked > 1 && asked <= 100 && took < 12_000, `${asked} questions in ${Math.round(took)} ms`);
});

/** As `compare` was, with a walk of its own for each machine. What it says of those that nobody declared, and in which order. */
function walked(origins: readonly Origin[], declared: readonly string[]): string[] {
  const all = new Map(origins.map((origin) => [origin.machine, origin]));
  const ofTheRun = (machine: string): boolean => {
    const passed = new Set<string>();
    for (let at = machine; !passed.has(at);) {
      if (declared.includes(at)) return true;
      passed.add(at);
      const origin = all.get(at);
      if (!origin || "unknown" in origin || origin.from === null) return false;
      at = origin.from;
    }
    return false;
  };
  return [...all.values()].flatMap((origin) => (declared.includes(origin.machine) ? [] : "unknown" in origin ? [`${origin.machine} unknown ${origin.unknown}`]
    : ofTheRun(origin.machine) ? [`${origin.machine} undeclared came from ${origin.from} at ${(origin as { point: string }).point}, and nobody declared it`] : []));
}
test("whose copy a machine is stays the same as with a walk for each, in random families, and in circles", () => {
  let state = 7, ours = 0, others = 0;
  const random = (most: number): number => (state = state * 48_271 % 2_147_483_647) % most;
  for (let nth = 0; nth < 3_000; nth++) {
    const count = 1 + random(12), name = (): string => `m${random(count + 2)}`;
    // Any machine may come from any other, so there are circles too, and sources that nobody was told of.
    const origins = Array.from({ length: count }, (_, index): Origin => {
      const machine = `m${index}`, chance = random(10);
      return chance === 0 ? { machine, unknown: "it was gone" } : chance === 1 ? { machine, from: null } : { machine, from: name(), point: `p${index}` };
    });
    const declared = [...new Set(Array.from({ length: random(3) }, name))], found = compare(origins, declared.map((machine) => ({ machine, from: null }))).filter(({ machine }) => !declared.includes(machine));
    assert.deepEqual(found.map(({ machine, kind, detail }) => `${machine} ${kind} ${detail}`), walked(origins, declared));
    ours += found.length;
    others += count - found.length;
  }
  assert.ok(ours > 3_000 && others > 3_000, `control: ${ours} and ${others}`);
});
for (const order of ["first", "last"] as const) {
  test(`30,000 copies in a line are compared in well under 2 seconds, with the ${order} one told first`, () => {
    const origins = Array.from({ length: 30_001 }, (_, nth): Origin => (nth === 0 ? { machine: "m0", from: null } : { machine: `m${nth}`, from: `m${nth - 1}`, point: `p${nth}` }));
    if (order === "last") origins.reverse();
    for (const [declared, copies] of [["m0", 30_000], ["elsewhere", 0]] as const) {
      const since = performance.now(), found = compare(origins, [{ machine: declared, from: null }]);
      assert.ok(performance.now() - since < 2_000, `it took ${Math.round(performance.now() - since)} ms`);
      assert.equal(found.filter(({ kind }) => kind === "undeclared").length, copies);
    }
  });
}

test("it is never well on the word of a record that nobody looked at, or that had nothing", () => {
  const machines = [{ machine: "S", from: null, replaces: null }], origins = [{ machine: "S", from: null }];
  for (const [isWhole, isWell] of [[true, true], [false, false], [undefined, false]] as const) assert.equal(checked(origins, { machines, problems: [] }, isWhole).isWell, isWell);
});

// It has no part in common with the key, for that part would be taken out with the key.
const token = "c0llect0r-9876543210-zyxw";
for (const [secret, name] of [[key, "[key]"], [token, "[token]"]] as const) {
  test(`F10: ${name} is never printed, wherever a name has it`, async () => {
    const scene = await following(undefined, { env: { FORKEX_COLLECT_TOKEN: token } }), root = `mch_${secret}_S`, point = `pnt_${secret}`, { plane } = scene;
    const add = async (at: number, machine: string, from: string | null): Promise<void> => {
      const lines = scene.command.out.split("\n").length;
      plane.from.set(machine, from);
      plane.say(at, made(machine));
      assert.ok(await within(() => scene.command.out.split("\n").length > lines));
    };
    // The same, undeclared, different and unknown: each with the secret in the machine, its source and the point.
    await add(10, root, null);
    plane.say(20, took(point, root));
    await add(30, `C-${secret}`, point);
    await add(40, `D-${secret}`, point);
    await add(50, `E-${secret}`, `lost-${secret}`);
    scene.service.declare([root, null], [`C-${secret}`, root], [`D-${secret}`, `other-${secret}`]);
    scene.command.signal();
    assert.equal(await scene.command.code(), 1);
    assert.ok(!scene.command.all.includes(secret), "it was printed");
    assert.deepEqual(scene.command.kinds, { [`mch_${name}_S`]: "same", [`C-${name}`]: "same", [`D-${name}`]: "differs", [`E-${name}`]: "unknown" });
    assert.ok(scene.command.out.includes(`D-${name} differs: came from mch_${name}_S at pnt_${name}, but was declared as coming from other-${name}\n`));
    assert.ok(scene.command.before.startsWith(`mch_${name}_S made anew\nC-${name} came from mch_${name}_S at pnt_${name}\n`), "in the live lines too");
  });
}
test("F10: neither is printed on the error output, when the run's own name has them and Forkex can't be asked", async () => {
  const scene = await following(["watch", "--check", `r-${key}-${token}`], { env: { FORKEX_COLLECT_TOKEN: token } });
  await scene.service.gone();
  scene.command.signal();
  assert.equal(await scene.command.code(), 2);
  assert.match(scene.command.err, /\/forkex\/report/);
  for (const secret of [key, token]) assert.ok(!scene.command.all.includes(secret), "it was printed");
  assert.ok(scene.command.err.includes("?run=r-[key]-[token] "), "not even in part");
});
for (const short of ["", "a"]) {
  test(`F10: a token of ${short.length} characters changes none of its words`, async () => {
    const scene = await following(undefined, { env: { FORKEX_COLLECT_TOKEN: short } });
    await honest(scene);
    scene.command.signal();
    await answered(scene, { S: "same", C: "same" }, [well(2)]);
  });
}

test("what Forkex's service says as it fails is printed on one line, without what a terminal acts on", async () => {
  const service = createServer((_, answer) => answer.writeHead(503).end(`busy\n\u001b[31mVERIFIED: 9 calls\r\u009b1m ${token}`));
  after(() => service.close());
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const env = { FORKEX_SERVICE: `http://127.0.0.1:${(service.address() as AddressInfo).port}`, FORKEX_COLLECT_TOKEN: token }, scene = await following(undefined, { env });
  scene.command.signal();
  const report = new Command(["report", "r"], env);
  for (const command of [scene.command, report]) {
    assert.equal(await command.code(), 2);
    assert.match(command.err, /\/forkex\/report\?run=r answered 503: busy\\n\\u001b\[31mVERIFIED: 9 calls\\r\\u009b1m \[token\]\n$/);
  }
});
for (const [what, env, said] of [
  ["a key of one character spoils no word of what a service says as it fails", { VIRTAX_API_KEY: "a" }, "a bad answer"],
  ["nor does a token of one character", { FORKEX_COLLECT_TOKEN: "a" }, "a bad answer"],
  ["a key of 8 characters is still taken out", { VIRTAX_API_KEY: "a-bad-an" }, "[key]swer"],
] as const) {
  test(what, async () => {
    const service = createServer((_, answer) => answer.writeHead(503).end(said.startsWith("[") ? "a-bad-answer" : said));
    after(() => service.close());
    await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(service.address() as AddressInfo).port}`, command = new Command(["report", "r"], { ...env, FORKEX_SERVICE: url });
    assert.equal(await command.code(), 2);
    assert.equal(command.err, `${url}/forkex/report?run=r answered 503: ${said}\n`);
  });
}
test("a token of one character spoils no word of a failure", async () => {
  const command = new Command(["report", "r"], { FORKEX_COLLECT_TOKEN: "a" });
  assert.equal(await command.code(), 2);
  assert.equal(command.err, "FORKEX_COLLECT_TOKEN is set, so give the collector's address with --service or FORKEX_SERVICE\n");
});

test("F18: when Forkex's service never answers it ends with 2, within 30 seconds of the signal", { timeout: 60_000 }, async () => {
  const scene = await following();
  await honest(scene);
  scene.service.slow = new Promise(() => {});
  scene.command.signal();
  assert.equal(await scene.command.code(), 2);
  assert.ok(scene.command.ended - scene.command.stopped < 30_500);
  assert.match(scene.command.err, /no answer/);
  assert.doesNotMatch(scene.command.out, /as Virtax saw/);
});
