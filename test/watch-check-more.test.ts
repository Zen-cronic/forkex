// What the other tests of `forkex watch --check` leave open: random histories of a cluster, in which a control node starts
// again, streams break and machines are started, removed or wrongly declared, and what one answer alone can't prove.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { clusterOf } from "../src/lineage/virtax.ts";
import { checked, watch, type Origin } from "../src/lineage/watch.ts";
import { endAll, following, honest, nap } from "./watch-check-of.ts";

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
  readonly #streams = new Set<() => void>();
  readonly points = new Map<string, string>();
  readonly machines = new Map<string, { from: string | null; state: "new" | "ran" | "gone" }>();
  /** Which machine each was made from. */
  readonly truth = new Map<string, string | null>();

  say(...events: Raw[]): void {
    this.#place += 1 + events.length % 2;
    if (this.isDown) return;
    for (const event of events) this.log.push({ at: this.#place, number: this.#told++, ...event });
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
          const ready = world.log.filter(({ number }) => number >= next);
          next = world.#told;
          yield* ready;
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
    for (const event of [...this.log]) if ((from === 0 || event["at"] > from) && (machine === undefined || event[event["what"]]["machine"] === machine)) yield event;
  }
}

/** A random history, and what the check says of it. */
async function play(seed: number, isCalm: boolean): Promise<{ isWell: boolean; wrong: string[] }> {
  let state = seed;
  const random = (): number => {
    state = state + 0x6d2b79f5 | 0;
    let mixed = Math.imul(state ^ state >>> 15, 1 | state);
    mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed;
    return ((mixed ^ mixed >>> 14) >>> 0) / 2 ** 32;
  };
  const one = <Item>(all: readonly Item[]): Item => all[Math.floor(random() * all.length)]!;
  const world = new World(), declared = new Map<string, string | null>(), origins: Origin[] = [], following = new AbortController(), lies = !isCalm && random() < 0.5;
  const stands = Promise.withResolvers<void>(), cluster = clusterOf(world.wire, { log: () => {}, over: () => {}, stands: stands.resolve });
  const running = watch(cluster, (origin) => void origins.push(origin), { signal: following.signal, asking: AbortSignal.timeout(5_000), takenOf: cluster.takenOf, wait: () => nap(1 + random() * 8) });
  await stands.promise;
  const make = (point: string | null, isOurs: boolean): void => {
    const machine = `m${world.truth.size}`, source = point === null ? null : world.points.get(point)!;
    world.truth.set(machine, source);
    world.machines.set(machine, { from: point, state: isCalm || random() < 0.9 ? "new" : one(["ran", "gone"] as const) });
    if (isOurs) declared.set(machine, lies && random() < 0.1 ? one([null, ...world.truth.keys()].filter((name) => name !== machine)) : source);
    world.say(names("machine_created", { machine }), ...(random() < 0.3 ? [names("changed", { id: machine })] : []));
  };
  make(null, true);
  for (let step = 0, steps = 3 + random() * 12; step < steps; step++) {
    const chance = random(), machine = one([...world.truth.keys()]), its = world.machines.get(machine)!, points = [...world.points.keys()];
    if (chance < 0.3) {
      const point = `p${world.points.size}`;
      world.points.set(point, machine);
      world.say(names("point_captured", { point, of: machine }));
    } else if (chance < 0.65 && points.length > 0) {
      const point = one(points);
      make(point, declared.has(world.points.get(point)!) && !(lies && random() < 0.15));
    } else if (chance < 0.7) make(null, false);
    else if (isCalm) await nap(1);
    else if (chance < 0.75) its.state = "ran";
    else if (chance < 0.78) { its.state = "gone"; world.say(names("machine_removed", { machine })); }
    else if (chance < 0.86) world.cut();
    else if (chance < 0.9) { world.fall(); if (random() < 0.5) await nap(random() * 10); make(points.length ? one(points) : null, false); world.isDown = false; }
    if (random() < 0.6) await nap(random() * 6);
  }
  // In place of the 2 seconds for which the command goes on watching.
  await nap(20);
  const isWhole = await cluster.isWhole();
  following.abort();
  await running;
  const { isWell } = checked(origins, { machines: [...declared].map(([machine, from]) => ({ machine, from, replaces: null })), problems: [] }, isWhole);
  const ofTheRun = (machine: string | null | undefined): boolean => machine != null && (declared.has(machine) || ofTheRun(world.truth.get(machine)));
  return { isWell, wrong: [...world.truth].filter(([machine, from]) => (declared.has(machine) ? declared.get(machine) !== from : ofTheRun(from))).map(([machine]) => machine) };
}

test("in random histories it never finds a run well that has a copy nobody declared, or a wrong origin", async () => {
  const count = Number(process.env["CHECKS"] ?? 400), from = Number(process.env["SEED"] ?? 1);
  let well = 0, wrong = 0;
  for (let at = 0; at < count; at += 100) {
    await Promise.all(Array.from({ length: Math.min(100, count - at) }, async (_, index) => {
      const seed = from + at + index, isCalm = seed % 4 === 0, said = await play(seed, isCalm);
      assert.ok(!said.isWell || said.wrong.length === 0, `seed ${seed}: it is well, and wrong are ${said.wrong.join(", ")}`);
      if (isCalm) assert.ok(said.isWell, `seed ${seed}: nothing went wrong, and it isn't well`);
      well += Number(said.isWell);
      wrong += Number(said.wrong.length > 0);
    }));
  }
  if (process.env["CHECKS"]) console.log(`${count} histories: ${well} well, ${wrong} with something wrong`);
  assert.ok(well > count / 4 && wrong > count / 10, `control: ${well} well, ${wrong} with something wrong`);
});

for (const [what, log, isWhole] of [
  ["all that was heard", [10, 20, 30], true],
  ["less than was heard, from a control node that lags behind", [10, 20], false],
] as const) {
  test(`an answer with ${what} ${isWhole ? "proves" : "doesn't prove"} that the record is whole`, async () => {
    const at = (place: number): Raw => ({ at: place, ...names("machine_created", { machine: `m${place}` }) }), stop = new AbortController();
    const cluster = clusterOf({
      unary: async () => ({}),
      stream: async function* () { yield* log.map(at); },
      follow: async (_service, _name, _request, options) => (async function* () { yield* [10, 20, 30].map(at); await new Promise((resolve) => options!.signal!.addEventListener("abort", resolve)); })(),
    }, { log: () => {}, over: () => {} });
    const running = watch(cluster, () => {}, { signal: stop.signal });
    await nap(20);
    assert.equal(await cluster.isWhole(), isWhole);
    stop.abort();
    await running;
  });
}

test("it is never well on the word of a record that nobody looked at, or that had nothing", () => {
  const machines = [{ machine: "S", from: null, replaces: null }], origins = [{ machine: "S", from: null }];
  for (const [isWhole, isWell] of [[true, true], [false, false], [undefined, false]] as const) assert.equal(checked(origins, { machines, problems: [] }, isWhole).isWell, isWell);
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
