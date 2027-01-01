// The comparison with the provider's list, tried at random: the lists agree only when no call is in one of them alone.
//
// Real clients run on machines that are copied at any moment, rolled back and lost, against a real ledger that is now and
// then out of reach. The provider is made up. It answers, or doesn't, or answers what the SDK sent again, its answers get
// lost on the way, and its list lacks calls that were not stored or come late. What has to come out is worked out from
// what was sent to the provider and to the ledger, never from the report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { compareList, recordsIn, type Compared, type Listed } from "../src/core/compare-list.ts";
import { Ledger, type SettleRequest } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";
import { Process } from "./process.ts";
import { from as numbers } from "./workers.ts";

interface Stored { id: string; key: string | null; /** The call that it was sent for, also when it has no key. */ call: string; /** When the list has it. Never, if it was not stored. */ from: number }
interface Machine { id: string; process: Process }
interface Played { agrees: boolean; /** In a run that is UNVERIFIED for another reason. */ unverified: boolean; /** Only calls that were never registered stand in the way. */ unregistered: boolean; forks: number; rollbacks: number; kinds: Set<string>; changed: number; wrong: string[] }
const runs = Number(process.env["FORKEX_RUNS"] ?? 1_500), first = Number(process.env["FORKEX_SEED"] ?? 1);

async function play(seed: number): Promise<Played> {
  const random = numbers(seed), chance = (p: number): boolean => random() < p, pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  // In some histories much goes wrong, in some little, and in some nothing.
  const rough = pick([0, 0, 0.15, 1]), bad = (p: number): boolean => chance(p * rough);
  // And in some only the ledger is out of reach.
  const isAlone = rough === 0 && chance(0.3), cut = (p: number): boolean => (isAlone ? chance(p) : bad(p));
  let drawn = 0, time = 0, forks = 0, rollbacks = 0;
  const fresh = (): string => String(++drawn).padStart(16, "0"), ledger = new Ledger(":memory:", () => time), stored: Stored[] = [];
  /** What reached the ledger: the answers by their IDs, with the calls they were for, the calls that were registered, and what the machine of each said came of it. */
  const told = new Map<string, Set<string>>(), registered = new Set<string>(), ends = new Map<string, SettleRequest>();
  /** Whether a machine told the ledger of calls that ran without it. */
  let isMissing = false;
  const reach = (machine: string, path: string, body: string): { status: number; text: string } => {
    const answer = tell(ledger, machine, path, body) as { granted?: { epoch: string; seq: number }; settled?: string }, sent = JSON.parse(body) as SettleRequest & { missed?: number };
    isMissing ||= (sent.missed ?? 0) > 0;
    if (answer.granted) registered.add(`${answer.granted.epoch}#${answer.granted.seq}`);
    if (answer.settled && sent.response !== null) told.set(sent.response, (told.get(sent.response) ?? new Set()).add(`${sent.epoch}#${sent.seq}`));
    if (answer.settled && sent.epoch.startsWith(`r/${machine}/`)) ends.set(`${sent.epoch}#${sent.seq}`, sent);
    return { status: 200, text: JSON.stringify(answer) };
  };
  /** The provider answers, and its list has it at once, later or never. */
  const answers = (key: string | null, sent = ""): string => {
    const id = `chatcmpl-${stored.length}`;
    stored.push({ id, key, call: sent.slice(0, -17), from: bad(0.1) ? Infinity : bad(0.1) ? time + 60 : time });
    return id;
  };
  const plan = (): ("start" | "close")[] => [...Array.from({ length: 1 + Math.floor(random() * 3) }, () => "start" as const), "close"];
  const machines: Machine[] = [{ id: "m0", process: new Process(plan(), fresh) }], points: { of: string; at: number; memory: Process }[] = [];
  ledger.expect("r", [{ machine: "m0", from: null }]);
  let made = 1;
  const add = async (memory: Process, source: { from: string; at: number; replaces?: string }): Promise<void> => {
    const id = `m${made++}`, copy = await memory.copy(fresh, false, () => chance(0.5));
    machines.push({ id, process: copy });
    if (copy.plan.length === 0) copy.plan.push(...plan());
    ledger.expect("r", [{ machine: id, ...source }]);
  };
  let isOut = false;
  for (; time < 400; time++) {
    // The ledger goes out of reach for a while at a time.
    if (cut(isOut ? 0.15 : 0.02)) isOut = !isOut;
    const moves = machines.flatMap(({ id, process }) => [...(process.plan.length > 0 ? [{ id, process, n: -1 }] : []), ...[...process.pending].filter(([, { kind }]) => kind !== "limit" || process.pending.size === 1).map(([n]) => ({ id, process, n }))]);
    if (moves.length === 0) break;
    if (made < 5 && chance(0.06)) {
      const source = pick(machines);
      await add(source.process, { from: source.id, at: time });
      forks++;
      continue;
    }
    if (points.length < 3 && chance(0.08)) {
      const { id, process } = pick(machines);
      points.push({ of: id, at: time, memory: await process.copy(fresh, false, () => chance(0.5)) });
      continue;
    }
    if (points.length > 0 && made < 7 && chance(0.06)) {
      const { of, at, memory } = pick(points), old = pick(machines);
      await add(memory, { from: of, at, replaces: old.id });
      // The old one is stopped with whatever it had under way, or goes on to its end.
      if (bad(0.5) || (old.process.plan.length === 0 && old.process.pending.size === 0)) machines.splice(machines.indexOf(old), 1);
      rollbacks++;
      continue;
    }
    if (bad(0.01)) answers(null);
    const { id, process, n } = pick(moves), pending = process.pending.get(n);
    const end = (value: unknown, failed = false): Promise<void> => process.take({ end: n, value, failed });
    if (!pending) await process.take({ do: process.plan.shift()! });
    else if (pending.kind === "wait" || pending.kind === "limit") await end(undefined);
    else if (pending.kind === "send") {
      if (pending.dead || cut(isOut ? 0.95 : 0.08)) await end(undefined, true);
      else if (pending.reached) await end(pending.reached.answer);
      else pending.reached = { answer: reach(id, pending.path, pending.body) };
    } else {
      // A call that is under way in a copy too: each sends it, or reads the one answer that had come.
      const key = pending.path === "" || bad(0.05) ? null : pending.path;
      if (!pending.reached) {
        // Of a call that the ledger never heard of, only the agent knows when the provider didn't get it either.
        if (pending.path === "" ? cut(0.7) : bad(0.08)) await end(undefined, true);
        else {
          if (bad(0.08)) answers(key, pending.path);
          pending.reached = { answer: answers(key, pending.path) };
        }
      } else if (bad(0.08)) await end(undefined, true);
      else if (pending.dead && chance(0.5)) await end(answers(key, pending.path));
      else await end(bad(0.05) ? null : pending.reached.answer);
    }
  }
  if (bad(0.3)) time += 100;

  const report = ledger.report("r"), kinds = new Set<string>(), wrong: string[] = [];
  /** The list as a file has it: in pages, in any order, with some records twice, and with texts that look like its own end. */
  const fileOf = (records: readonly Listed[], more: boolean): string => {
    const all = [...records, ...records.filter(() => chance(0.1))].sort(() => random() - 0.5).map(({ id, key }) => ({ input: [{ content: "}\n{\"data\": [], \"has_more\": true} \\" }], id, metadata: key === null ? pick([null, { run: "r" }]) : { run: "r", forkex: key } }));
    const cut = Math.floor(random() * (all.length + 1));
    return chance(0.5) ? JSON.stringify({ data: all, has_more: more }, null, pick([0, 2])) : `${JSON.stringify({ data: all.slice(0, cut), has_more: true })}${pick(["", "\n"])}${JSON.stringify({ data: all.slice(cut), has_more: more })}`;
  };
  const said = (records: readonly Listed[], more = false): Compared => {
    const read = recordsIn(fileOf(records, more), "r");
    return compareList(report, read.records, read.complete);
  };
  /** What is in one list only: answers by their IDs, and calls that have none by their own. */
  const alone = (records: readonly Listed[]): string[] => {
    const ids = new Set(records.map(({ id }) => id)), isNamed = (call: string): boolean => records.some(({ id, key }) => key?.startsWith(`${call}-`) || (key === null && told.get(id)?.has(call)));
    return [
      ...[...ids].filter((id) => !told.has(id)), 
      // Copies that had one answer of a call without a number told of it as calls of their own. The list has one.
      ...[...told].flatMap(([id, calls]) => Array<string>(calls.size - (ids.has(id) ? 1 : 0)).fill(id)),
      ...[...registered].filter((call) => {
        const end = ends.get(call);
        // A copy's answer doesn't tell what its source got, when that said itself that it got one.
        if (end) return end.outcome === "ok" && end.response === null && !records.some(({ id, key }) => key?.startsWith(`${call}-`) && !told.has(id));
        return !isNamed(call);
      }),
    ].sort();
  };

  const callOf = new Map(stored.map(({ id, call }) => [id, call]));
  const list = stored.filter(({ from }) => from <= time).map(({ id, key }) => ({ id, key })), answer = said(list), expected = alone(list);
  const differing = answer.found.filter(({ kind }) => kind !== "same");
  for (const { kind } of differing) kinds.add(kind);
  if (JSON.stringify(differing.map(({ response, call }) => response ?? call).sort()) !== JSON.stringify(expected)) wrong.push(`seed ${seed}: in one list only are ${expected.join(", ")}, and not ${JSON.stringify(differing)}`);
  if (answer.agrees !== (expected.length === 0 && list.length > 0 && !isMissing)) wrong.push(`seed ${seed}: agrees is ${answer.agrees}`);
  if (said(list, true).agrees) wrong.push(`seed ${seed}: agrees with a list that isn't complete`);
  // Of two lists that agree, each single change to one of them must be seen.
  let changed = 0;
  for (const [index, { id, key }] of answer.agrees ? list.entries() : []) {
    const other = list.filter((one) => one.id !== id), another = other.find((one) => one.key !== null && one.key.slice(0, -17) !== callOf.get(id));
    const changes: [string, Listed[]][] = [
      ["lacks it", other], ["has one more with its key", [...list, { id: "chatcmpl-more", key }]], ["has one more without a key", [...list, { id: "chatcmpl-more", key: null }]],
      ["has another ID for it", [...other, { id: "chatcmpl-other", key }]], ["has it with a key of nobody's", [...other, { id, key: `r/m0/nobody#1-${fresh()}` }]],
      ...(another ? [["has it under another's key", [...other, { id, key: another.key }]] as [string, Listed[]]] : []),
    ];
    for (const [what, records] of changes) {
      changed++;
      if (said(records).agrees) wrong.push(`seed ${seed}: agrees with a list that ${what}, record ${index}`);
    }
  }
  ledger.close();
  return { agrees: answer.agrees, unverified: answer.agrees && report.verdict === "UNVERIFIED", unregistered: isMissing && expected.length === 0 && list.length > 0, forks, rollbacks, kinds, changed, wrong };
}

test(`in ${runs} histories the lists agree exactly when no call is in one of them only`, async () => {
  const played: Played[] = [];
  for (let seed = first; seed < first + runs; seed++) played.push(await play(seed));
  const wrong = played.flatMap((one) => one.wrong);
  assert.deepEqual(wrong.slice(0, 5), [], `${wrong.length} mistakes`);
  // It must not pass by never agreeing, or by never playing what makes it hard.
  const share = (is: (one: Played) => boolean): number => played.filter(is).length / runs;
  const shares = { agrees: share(({ agrees }) => agrees), unverified: share(({ unverified }) => unverified), forks: share(({ agrees, forks }) => agrees && forks > 0), rollbacks: share(({ agrees, rollbacks }) => agrees && rollbacks > 0), ...Object.fromEntries(["twice", "unreported", "outside", "unlisted", "open"].map((kind) => [kind, share(({ kinds }) => kinds.has(kind))])) };
  const unregistered = share((one) => one.unregistered);
  if (process.env["FORKEX_SHARES"]) console.log(shares, unregistered, played.reduce((sum, { changed }) => sum + changed, 0));
  assert.ok(runs < 1_000 || unregistered > 0.03, `only ${unregistered} of the histories have calls that only Forkex's list may lack`);
  if (runs >= 1_000) for (const [what, had] of Object.entries(shares)) assert.ok(had > 0.05, `${what}: only ${had} of the histories`);
});
