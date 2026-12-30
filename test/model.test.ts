// The promise, tried at random: a run that is VERIFIED has exactly the operations the provider received.
//
// The real client runs here. Everything it takes from outside its memory comes through `Outside`, so a process can be
// copied at any await, as a Point copies it: a new client is given the same inputs up to that instant, and goes its own
// way after. Messages are lost, repeated and late; processes hang, die and start anew. Machines are rolled back to
// points taken at any time, and sleep and wake. An answer that had arrived when a machine was captured, and that nobody had
// read yet, is read by the copy, perhaps long after it has learned its own epoch. What a machine remembers is read from
// these processes, never from the ledger, and `memoryOf` and `undoneIn` have to say the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger, type Operation, type Report } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";
import { loadMemoryOf, loadUndoneIn, named, type MemoryOf, type UndoneIn } from "./memory-of.ts";
import { Process, type Pending } from "./process.ts";

interface Receipt { id: string; process: Process; unclaimed: boolean; afterClose: boolean }

interface Machine { id: string; /** How often its connections were cut, by a capture or a sleep. */ cuts: number; processes: Process[]; /** Every process it had. */ ever: Process[]; asleep: boolean; killed: boolean; replaces: string | null }
/** `mistakes` is what `memoryOf` said wrongly, and `unsure` where it was not sure, at any VERIFIED checkpoint. `sure` and `undone` count what it said of the last one. `late` counts the grants read after a move to a newer epoch. */
interface Played { verified: boolean; forks: number; rollbacks: number; undone: number; late: number; sure: number; unsure: string[]; mistakes: string[]; run: InRun; problems: string[] }
/** The same for `undoneIn`. `kept` counts the calls of replaced machines that are not undone, since a standing one has them. */
interface InRun { sure: boolean; undone: number; kept: number; unsure: string[]; mistakes: string[] }
const sorted = (all: Iterable<string>): string[] => [...all].sort();

async function play(seed: number, harsh: boolean, memoryOf?: MemoryOf, undoneIn?: UndoneIn): Promise<Played> {
  let state = seed;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const chance = (p: number): boolean => random() < p;
  // Some harsh runs lose much, and some so little that they can still be vouched for.
  const rough = harsh ? [0.1, 0.4, 1][Math.floor(random() * 3)]! : 0;
  const bad = (p: number): boolean => harsh && chance(p * rough);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  let made = 0, clock = 0, forks = 0, rollbacks = 0;
  const fresh = (): string => `value-${++made}`;
  const plan = (): ("start" | "close")[] => {
    const some = (): ("start" | "close")[] => [...Array.from({ length: 1 + Math.floor(random() * 3) }, () => "start" as const), "close"];
    return chance(0.3) ? [...some(), ...some()] : some();
  };
  const ledger = new Ledger(":memory:", () => clock);
  const receipts: Receipt[] = [];
  const machines: Machine[] = [];
  const add = (cuts: number, processes: Process[], replaces: string | null = null): Machine => {
    const machine: Machine = { id: `m${machines.length}`, cuts, processes, ever: [...processes], asleep: false, killed: false, replaces };
    machines.push(machine);
    return machine;
  };
  add(0, [new Process(plan(), fresh), ...(bad(0.25) ? [new Process(plan(), fresh)] : [])]);
  const points: { of: string; at: number; cuts: number; processes: Process[] }[] = [];
  ledger.expect("r", [{ machine: "m0", from: null }]);
  const late: { machine: string; path: string; body: string }[] = [];
  const reach = (machine: string, path: string, body: string): { status: number; text: string } => {
    try {
      return { status: 200, text: JSON.stringify(tell(ledger, machine, path, body)) };
    } catch (error) {
      return { status: 400, text: String(error) };
    }
  };

  const byId = (id: string): Machine => machines.find((machine) => machine.id === id)!;
  /** What the machine's memory holds, less the work that the README's two limits leave out of every report. */
  const holds = (id: string): Set<string> => new Set(byId(id).ever.filter(({ known }) => known)
    .flatMap(({ results }) => results.filter(({ key, unseen }) => !(key === "" && unseen)).map(({ answer, key }) => answer ?? `without an id: ${key}`)));
  const undoneBy = (id: string): Set<string> | null => {
    const { replaces } = byId(id);
    if (replaces === null) return null;
    const own = holds(id);
    return new Set([...holds(replaces), ...(undoneBy(replaces) ?? [])].filter((one) => !own.has(one)));
  };
  const mistakes: string[] = [], unsure: string[] = [];
  let sure = 0, undone = 0;
  const run: InRun = { sure: false, undone: 0, kept: 0, unsure: [], mistakes: [] };
  const list = (operations: Operation[]): string => JSON.stringify(sorted(operations.map((one) => one.response ?? `without an id: ${named(one)}`)));
  /** A call is undone when no standing machine's memory holds it. */
  const compareRun = (report: Report): void => {
    if (!undoneIn) return;
    const said = undoneIn(report);
    run.sure = said.sure;
    if (!said.sure) run.unsure.push(`seed ${seed}, step ${clock}: ${said.why}`);
    const replaced = new Set(machines.map(({ replaces }) => replaces));
    const held = (standing: boolean): Set<string> => new Set(machines.filter(({ id }) => replaced.has(id) !== standing).flatMap(({ id }) => [...holds(id)]));
    const now = held(true), before = [...held(false)], gone = before.filter((one) => !now.has(one));
    [run.undone, run.kept] = [gone.length, before.length - gone.length];
    if (said.sure && list(said.undone) !== JSON.stringify(sorted(gone))) run.mistakes.push(`seed ${seed}, step ${clock}: undone in the run is ${JSON.stringify(sorted(gone))}, not ${list(said.undone)}`);
  };
  const compare = (report: Report): void => {
    if (!memoryOf) return;
    sure = undone = 0;
    for (const { id } of machines) {
      const said = memoryOf(report, id);
      if (!said.sure) {
        unsure.push(`seed ${seed}, step ${clock}: ${id}: ${said.why}`);
        continue;
      }
      sure++;
      undone += said.undone?.length ?? 0;
      const truth = undoneBy(id);
      for (const [what, says, is] of [["remembers", list(said.remembered), JSON.stringify(sorted(holds(id)))], ["has undone", said.undone ? list(said.undone) : "null", JSON.stringify(truth && sorted(truth))]] as const) {
        if (says !== is) mistakes.push(`seed ${seed}, step ${clock}: ${id} ${what} ${is}, not ${says}`);
      }
    }
  };

  const check = (): string[] => {
    const report = ledger.report("r");
    if (report.verdict === "VERIFIED") {
      // The two limits the README names: unclaimed work after a close, and work of a process the ledger never heard.
      const due = receipts.filter(({ process, unclaimed, afterClose }) => !(unclaimed && (afterClose || !process.known)));
      const wrong = `seed ${seed} is VERIFIED and wrong at step ${clock}`;
      assert.equal(report.count, due.length, wrong);
      // An operation whose answer had no id is counted, and cannot be matched.
      const ids = new Set(due.map(({ id }) => id));
      for (const { response } of report.operations) assert.ok(response === null || ids.delete(response), wrong);
      compare(report);
      compareRun(report);
    }
    return report.problems.map(({ kind, detail }) => `${kind}: ${detail}`);
  };

  let outage = false;
  /** One started with nothing left to do has to say so all the same. */
  const finishes = (processes: Process[]): void => {
    for (const process of processes) if (process.plan.length === 0 && [...process.pending.values()].every(({ kind }) => kind === "limit") && !bad(0.3)) process.plan.push("close");
  };
  /** A request is tried three times, so a third cut within one request can use them up. Only the harsh runs go there. */
  const spare = ({ cuts }: { cuts: number }): boolean => harsh || cuts < 2;
  /**
   * Most answers to claims that are on their way have arrived in the memory that is copied, and half of the others. What a
   * point holds is settled when it is taken. With nothing lost only the answers to claims do: a copy that reads the answer
   * to its source's settlement or close does not send its own, and the run may then stay UNVERIFIED.
   */
  const arrived = ({ path }: Pending): boolean => (path.endsWith("/claim") ? chance(0.8) : harsh && chance(0.5));
  const copies = (processes: Process[], queued: () => boolean): Promise<Process[]> => Promise.all(processes.map((process) => process.copy(fresh, queued(), arrived)));
  for (; clock < 1_000; clock++) {
    // The ledger goes out of reach for a while at a time, not for one message.
    if (bad(outage ? 0.12 : 0.03)) outage = !outage;
    const awake = machines.filter((machine) => !machine.killed && !machine.asleep), asleep = machines.filter((machine) => machine.asleep);
    const able = awake.filter(spare);
    if (machines.length < 5 && able.length > 0 && chance(0.06)) {
      const from = pick(able);
      const { id, processes } = add(from.cuts + 1, await copies(from.processes, () => bad(0.5)));
      ledger.expect("r", [{ machine: id, from: from.id, at: clock }]);
      finishes(processes);
      forks++;
      continue;
    }
    if (points.length < 4 && able.length > 0 && chance(0.05)) {
      // The point keeps what had not left the machine. Whether that is ever sent is seen when a machine is made from it.
      const { id, cuts, processes } = pick(able);
      points.push({ of: id, at: clock, cuts, processes: await copies(processes, () => true) });
      continue;
    }
    if (points.length > 0 && machines.length < 8 && chance(0.05)) {
      const point = pick(points), old = pick(machines);
      const { id, processes } = add(point.cuts + 1, await copies(point.processes, () => bad(0.5)), old.id);
      ledger.expect("r", [{ machine: id, from: point.of, at: point.at, replaces: old.id }]);
      if (chance(0.5)) for (const process of processes) process.plan.push(...plan());
      finishes(processes);
      // The old one is stopped, or left to close. With nothing lost, it is stopped only once it has closed.
      const over = !old.asleep && old.processes.every(({ plan: left, pending }) => left.length === 0 && [...pending.values()].every(({ kind }) => kind === "limit"));
      if (over ? chance(0.4) : bad(0.3)) Object.assign(old, { killed: true, asleep: false, processes: [] });
      rollbacks++;
      continue;
    }
    if (asleep.length > 0 && chance(0.2)) {
      pick(asleep).asleep = false;
      continue;
    }
    if (able.length > 0 && chance(0.03)) {
      const machine = pick(able);
      machine.asleep = true;
      machine.cuts++;
      for (const process of machine.processes) process.cut(bad(0.5), arrived);
      continue;
    }
    if (late.length > 0 && chance(0.1)) {
      const { machine, path, body } = late.splice(Math.floor(random() * late.length), 1)[0]!;
      reach(machine, path, body);
      continue;
    }
    if (chance(0.1)) check();
    const moves = awake.flatMap((machine) => machine.processes.flatMap((process) => {
      const waiting = [...process.pending].filter(([, { kind }]) => kind !== "limit" || process.pending.size === 1 || bad(0.05));
      return [...waiting.map(([n, pending]) => ({ machine, process, n, pending })), ...(process.plan.length > 0 ? [{ machine, process, n: -1, pending: undefined }] : [])];
    }));
    if (moves.length === 0) {
      if (asleep.length === 0) break;
      continue;
    }
    const { machine, process, n, pending } = pick(moves);
    const { id, processes, ever } = machine;
    // What had arrived when the machine was captured is mostly left unread for a while, so that much of it is read late.
    if (pending?.buffered && chance(0.9)) continue;
    if (bad(0.01)) {
      // The process dies, and perhaps another is started in its place.
      const anew = chance(0.7) ? [new Process(plan(), fresh)] : [];
      processes.splice(processes.indexOf(process), 1, ...anew);
      ever.push(...anew);
      continue;
    }
    const end = (value: unknown, failed = false): Promise<void> => process.take({ end: n, value, failed });
    if (!pending) await process.take({ do: process.plan.shift()! });
    else if (pending.kind === "wait" || pending.kind === "limit") await end(undefined);
    else if (pending.kind === "call") {
      if (!pending.reached) {
        const answer = bad(0.05) ? null : fresh();
        // A null id is an answer whose id the caller cannot read. The provider's receipt has one all the same.
        receipts.push({ id: answer ?? fresh(), process, unclaimed: pending.path === "", afterClose: pending.unseen });
        pending.reached = { answer };
      } else if (bad(0.05) || (harsh && pending.dead && chance(0.5))) await end(undefined, true);
      else if (!bad(0.03)) await end(pending.reached.answer);
    } else if (pending.dead) await end(undefined, true);
    else if (pending.reached) await (bad(0.1) ? end(undefined, true) : end(pending.reached.answer));
    else if (bad(outage ? 0.95 : 0.04)) {
      if (chance(0.3)) late.push({ machine: id, path: pending.path, body: pending.body });
      await end(undefined, true);
    } else {
      pending.reached = { answer: reach(id, pending.path, pending.body) };
      process.known = true;
      if (bad(0.05)) late.push({ machine: id, path: pending.path, body: pending.body });
    }
  }
  for (const { machine, path, body } of late) reach(machine, path, body);
  const problems = check(), lateGrants = machines.flatMap(({ ever }) => ever).reduce((sum, process) => sum + process.late, 0);
  ledger.close();
  return { verified: problems.length === 0, forks, rollbacks, undone, late: lateGrants, sure, unsure, mistakes, run, problems };
}

const runs = Number(process.env["FORKALLIE_RUNS"] ?? 3_000), first = Number(process.env["FORKALLIE_SEED"] ?? 1);
const memoryOf = loadMemoryOf(), undoneIn = loadUndoneIn();
for (const loading of [memoryOf, undoneIn]) loading.catch(() => {});
// Each mode has a file of its own, so that they run side by side: model-harsh.test.ts loads this one.
for (const harsh of [process.env["FORKALLIE_HARSH"] === "yes"]) {
  const how = harsh ? "with messages lost and late, and processes dying" : "with nothing lost";
  // Played whatever the range is, since few seeds have these histories (L1b). In 11825 a machine reads the answer to its
  // source's repeated claim, and in 17469 one reads a grant that its source lost.
  const fixed = harsh ? 17469 : 11825;
  const seeds = [...new Set([...Array.from({ length: runs }, (_, index) => first + index), fixed])];
  let playing: Promise<Played[]> | undefined;
  // Played once, for all three tests.
  const all = (): Promise<Played[]> => playing ??= (async () => {
    const judges = [await memoryOf.catch(() => undefined), await undoneIn.catch(() => undefined)] as const;
    const played: Played[] = [];
    for (const seed of seeds) played.push(await play(seed, harsh, ...judges));
    return played;
  })();

  test(`no run in ${runs} is vouched for wrongly, ${how}`, { concurrency: true }, async () => {
    const played = await all();
    // Nothing was lost, so nothing may stand in the way.
    if (!harsh) for (const [index, { problems }] of played.entries()) assert.deepEqual(problems, [], `seed ${seeds[index]} lost nothing and is UNVERIFIED`);
    // The test must not pass by never vouching for anything.
    for (const what of ["forks", "rollbacks"] as const) {
      const verified = played.filter((one) => one.verified && one[what] > 0).length;
      assert.ok(runs < 1_000 || verified > runs * (harsh ? 0.02 : 0.5), `only ${verified} runs with ${what} were verified`);
    }
  });

  test(`G11: in every VERIFIED run in ${runs}, what memoryOf is sure of is what the machines remember, ${how}`, { concurrency: true }, async () => {
    await memoryOf;
    const played = await all();
    const wrong = played.flatMap(({ mistakes }) => mistakes);
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} mistakes`);
    const verified = played.filter((one) => one.verified);
    // L7: at every VERIFIED checkpoint, and not only at the last.
    if (!harsh) assert.deepEqual(played.flatMap(({ unsure }) => unsure).slice(0, 5), [], "with nothing lost it is always sure");
    // The test must not pass by never being sure, or by never undoing anything.
    const telling = verified.filter(({ sure, undone }) => sure > 0 && undone > 0).length;
    assert.ok(runs < 1_000 || telling > runs * (harsh ? 0.005 : 0.3), `only ${telling} runs had a call undone`);
    // L7: and not by never playing the histories of L1.
    const late = verified.filter(({ sure, late: grants }) => sure > 0 && grants > 0).length;
    assert.ok(runs < 1_000 || late > runs * (harsh ? 0.002 : 0.05), `only ${late} runs had a late grant`);
  });

  test(`K1: in every VERIFIED run in ${runs}, what undoneIn is sure of is what no standing machine remembers, ${how}`, { concurrency: true }, async () => {
    await undoneIn;
    const played = await all();
    const wrong = played.flatMap(({ run }) => run.mistakes);
    assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} mistakes`);
    const verified = played.filter((one) => one.verified);
    if (!harsh) assert.deepEqual(played.flatMap(({ run }) => run.unsure).slice(0, 5), [], "with nothing lost it is always sure");
    // The test must not pass by never being sure, by never undoing anything, or by undoing all that a replaced machine did.
    for (const what of ["undone", "kept"] as const) {
      const telling = verified.filter(({ run }) => run.sure && run[what] > 0).length;
      assert.ok(runs < 1_000 || telling > runs * (harsh ? 0.005 : 0.3), `only ${telling} runs had a call ${what}`);
    }
  });
}
