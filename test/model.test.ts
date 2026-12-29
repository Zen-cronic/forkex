// The promise, tried at random: a run that is VERIFIED has exactly the operations the provider received.
//
// The real client runs here. Everything it takes from outside its memory comes through `Outside`, so a process can be
// copied at any await, as a Point copies it: a new client is given the same inputs up to that instant, and goes its own
// way after. Messages are lost, repeated and late; processes hang, die and start anew.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ForkTallie, type Outside } from "../src/client/index.ts";
import { Ledger } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";

type Kind = "send" | "call" | "wait" | "limit";
interface Pending {
  kind: Kind; path: string; body: string; end: (value: unknown, failed: boolean) => void;
  /** Set once the other side has it. A fork's connection is dead by then, though the answer may be in its memory. */
  reached?: { answer: unknown }; dead?: boolean;
  unseen: boolean;
}
type Input = { do: "start" | "close" } | { end: number; value: unknown; failed: boolean };
interface Receipt { id: string; process: Process; unclaimed: boolean; afterClose: boolean }
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

class Process {
  readonly inputs: Input[] = [];
  readonly randoms: string[] = [];
  readonly pending = new Map<number, Pending>();
  plan: ("start" | "close")[];
  /** Whether anything this memory sent ever reached the ledger. */
  known = false;
  #next = 0;
  #drawn = 0;
  #closes = 0;
  readonly #client: ForkTallie;

  constructor(plan: ("start" | "close")[], fresh: () => string, randoms: readonly string[] = []) {
    this.plan = plan;
    this.randoms.push(...randoms);
    const later = (kind: Kind, path = "", body = "", unseen = false): Promise<unknown> => new Promise((resolve, reject) => {
      this.pending.set(this.#next++, { kind, path, body, unseen, end: (value, failed) => (failed ? reject(new Error("lost")) : resolve(value)) });
    });
    const outside: Outside = {
      send: (url, body) => later("send", url, body) as Promise<{ status: number; text: string }>,
      random: () => (this.randoms[this.#drawn++] ??= fresh()),
      wait: (_, idle) => later(idle ? "limit" : "wait") as Promise<void>,
    };
    this.#client = new ForkTallie({ url: "", run: "r" }, outside);
    this.#call = (key) => later("call", key ?? "", "", key === undefined && this.#closes > 0) as Promise<string | null>;
  }
  readonly #call: (key: string | undefined) => Promise<string | null>;

  /** One input from outside. Everything the process does follows from these. */
  async take(input: Input): Promise<void> {
    this.inputs.push(input);
    if ("end" in input) {
      const { end } = this.pending.get(input.end)!;
      this.pending.delete(input.end);
      end(input.value, input.failed);
    } else if (input.do === "close") {
      this.#closes++;
      void this.#client.close();
    } else void this.#client.operation("chat", ({ key }) => this.#call(key), { responseId: (id) => id ?? undefined }).catch(() => {});
    await settled();
  }
  /** `queued` lets the fork send for itself what had not left its source, as it was written then. */
  async copy(fresh: () => string, queued: boolean): Promise<Process> {
    const twin = new Process([...this.plan], fresh, this.randoms);
    for (const input of this.inputs) await twin.take(input);
    twin.known = this.known;
    for (const [n, { kind, reached, dead }] of this.pending) {
      const pending = twin.pending.get(n)!;
      assert.equal(pending.body, this.pending.get(n)!.body, "the copy is exact");
      if (reached) pending.reached = reached;
      pending.dead = dead === true || reached !== undefined || (kind === "send" && !queued);
    }
    return twin;
  }
}

async function play(seed: number, harsh: boolean): Promise<{ verified: boolean; forks: number; problems: string[] }> {
  let state = seed;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const chance = (p: number): boolean => random() < p;
  const bad = (p: number): boolean => harsh && chance(p);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  let made = 0, clock = 0, forks = 0;
  const fresh = (): string => `value-${++made}`;
  const plan = (): ("start" | "close")[] => {
    const some = (): ("start" | "close")[] => [...Array.from({ length: 1 + Math.floor(random() * 3) }, () => "start" as const), "close"];
    return chance(0.3) ? [...some(), ...some()] : some();
  };
  const ledger = new Ledger(":memory:", () => clock);
  const receipts: Receipt[] = [];
  const machines: { id: string; depth: number; processes: Process[] }[] = [{ id: "m0", depth: 0, processes: [new Process(plan(), fresh)] }];
  if (bad(0.25)) machines[0]!.processes.push(new Process(plan(), fresh));
  ledger.expect("r", [{ machine: "m0", from: null }]);
  const late: { machine: string; path: string; body: string }[] = [];
  const reach = (machine: string, path: string, body: string): { status: number; text: string } => {
    try {
      return { status: 200, text: JSON.stringify(tell(ledger, machine, path, body)) };
    } catch (error) {
      return { status: 400, text: String(error) };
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
    }
    return report.problems.map(({ kind, detail }) => `${kind}: ${detail}`);
  };

  let outage = false;
  for (; clock < 600; clock++) {
    // The ledger goes out of reach for a while at a time, not for one message.
    if (bad(outage ? 0.12 : 0.03)) outage = !outage;
    if (machines.length < 5 && chance(0.06)) {
      // A request is tried three times, so a third capture within one request can use them up. Only the harsh runs go there.
      const from = pick(machines.filter(({ depth }) => harsh || depth < 2));
      const id = `m${machines.length}`;
      machines.push({ id, depth: from.depth + 1, processes: await Promise.all(from.processes.map((process) => process.copy(fresh, bad(0.5)))) });
      ledger.expect("r", [{ machine: id, from: from.id, at: clock }]);
      // One forked with nothing left to do has to say so all the same.
      for (const process of machines.at(-1)!.processes) if (process.plan.length === 0 && [...process.pending.values()].every(({ kind }) => kind === "limit") && !bad(0.3)) process.plan.push("close");
      forks++;
      continue;
    }
    if (late.length > 0 && chance(0.1)) {
      const { machine, path, body } = late.splice(Math.floor(random() * late.length), 1)[0]!;
      reach(machine, path, body);
      continue;
    }
    if (chance(0.1)) check();
    const moves = machines.flatMap(({ id, processes }) => processes.flatMap((process) => {
      const waiting = [...process.pending].filter(([, { kind }]) => kind !== "limit" || process.pending.size === 1 || bad(0.05));
      return [...waiting.map(([n, pending]) => ({ id, process, processes, n, pending })), ...(process.plan.length > 0 ? [{ id, process, processes, n: -1, pending: undefined }] : [])];
    }));
    if (moves.length === 0) break;
    const { id, process, processes, n, pending } = pick(moves);
    if (bad(0.01)) {
      // The process dies, and perhaps another is started in its place.
      processes.splice(processes.indexOf(process), 1, ...(chance(0.7) ? [new Process(plan(), fresh)] : []));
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
  const problems = check();
  ledger.close();
  return { verified: problems.length === 0, forks, problems };
}

const runs = Number(process.env["FORKTALLIE_RUNS"] ?? 3_000), first = Number(process.env["FORKTALLIE_SEED"] ?? 1);
for (const harsh of [false, true]) {
  test(`no run in ${runs} is vouched for wrongly, ${harsh ? "with messages lost and late, and processes dying" : "with nothing lost"}`, { concurrency: true }, async () => {
    let forked = 0;
    for (let seed = first; seed < first + runs; seed++) {
      const { verified, forks, problems } = await play(seed, harsh);
      if (verified && forks > 0) forked++;
      // Nothing was lost, so nothing may stand in the way.
      if (!harsh) assert.deepEqual(problems, [], `seed ${seed} lost nothing and is UNVERIFIED`);
    }
    // The test must not pass by never vouching for anything.
    assert.ok(runs < 1_000 || forked > runs * (harsh ? 0.03 : 0.5), `only ${forked} forked runs were verified`);
  });
}
