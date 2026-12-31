// Puts one run together from the journals of several workers. Nothing is counted here: the entries are handed to a ledger,
// in an order in which they can have happened, and it reports as it would for a single worker.
import type { DatabaseSync } from "node:sqlite";
import { Database, epochOf, Ledger, LedgerError, listed, once, Refused, TooMuch, type ClaimRequest, type Epoch, type Expected, type Forking, type Heard, type Limits, type PresentRequest, type Problem, type Quiet, type Report, type SettleRequest } from "./ledger.ts";
import type { Entry } from "./station.ts";
import { claimIn, isKeptWhole, presentIn, refusalIn, refuse, refusedPath, refusedText, settleIn, tracesIn, tracesPath, unkept, whole, word } from "./told.ts";

export interface From { journal: string; worker: string }
export type Collected = Report & { workers: Heard[]; quiet: Quiet[]; until: number | null };
/**
 * How many hand-overs of a journal are remembered whose last entry is not here. A service has one under way at a time, so
 * there are more only if requests are held up. Then the later ones are dropped, and which those are depends on the order.
 * No verdict is wrong by that: until a service says again up to when it had handed over everything, which it does about
 * every 2 s, the run stays UNVERIFIED.
 */
const mostAhead = 100;
/** The layout of a collector's file. A change to its tables is a new number, and a new file. */
const layout = 8;
/** Milliseconds by which the clocks of two workers may differ. */
const apart = 2_000;
/** Journals that one run may have. */
const mostJournals = 256;

type Request = { path: "/forkex/claim"; request: ClaimRequest } | { path: "/forkex/settle"; request: SettleRequest } | { path: "/forkex/present"; request: PresentRequest };
type Line = Request & Pick<Entry, "n" | "at" | "machine" | "granted"> & { journal: string };
interface Journal { journal: string; worker: string; through: number; heard: number; upto: number | null }

function read(path: string, body: string): Request {
  if (path === "/forkex/claim") return { path, request: claimIn(body) };
  if (path === "/forkex/settle") return { path, request: settleIn(body) };
  if (path === "/forkex/present") return { path, request: presentIn(body) };
  return refuse(`a machine may not use ${path}`);
}
const short = (journal: string): string => journal.slice(0, 8);
/** The last moment that a date can have. */
const lastDate = 8.64e15;
const time = (ms: number): string => new Date(Math.min(ms, lastDate)).toISOString();

export class Collector {
  readonly #db: DatabaseSync;
  readonly #ledger: Ledger;
  readonly #clock: () => number;
  readonly #limits: Limits;

  constructor(file: string, { now = Date.now, limits = {} }: { now?: () => number; limits?: Limits } = {}) {
    this.#clock = now;
    this.#limits = limits;
    this.#db = new Database(file);
    const { tables, own } = this.#db.prepare("SELECT COUNT(*) AS tables, TOTAL(name = 'journals') AS own FROM sqlite_master").get() as { tables: number; own: number };
    if (tables > 0 && own === 0) throw new LedgerError(`${file} is a service's: give the collector a file of its own`);
    // Of a run it keeps only what whoever forks the machines said. The rest is there during a report.
    this.#ledger = new Ledger(this.#db, this.#clock, limits, { apart, layout });
    this.#db.exec(`
      -- Everything up to through is here. upto is the worker's clock at a moment when that was all it had answered.
      -- said is such a moment too, when nobody named the last entry: it counts while nothing is missing.
      CREATE TABLE IF NOT EXISTS journals (journal TEXT PRIMARY KEY, worker TEXT NOT NULL, through INTEGER NOT NULL DEFAULT 0, heard INTEGER NOT NULL, upto INTEGER, said INTEGER) WITHOUT ROWID;
      -- Such moments when everything up to n was all, one for each entry. They count once all of that is here, whatever comes after it.
      CREATE TABLE IF NOT EXISTS waiting (journal TEXT NOT NULL, n INTEGER NOT NULL, upto INTEGER NOT NULL, PRIMARY KEY (journal, n)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS entries (journal TEXT NOT NULL, n INTEGER NOT NULL, at INTEGER NOT NULL, machine TEXT NOT NULL, path TEXT NOT NULL, body TEXT NOT NULL, granted TEXT NOT NULL, run TEXT, PRIMARY KEY (journal, n));
      CREATE INDEX IF NOT EXISTS entries_of ON entries (run, journal, n) WHERE run IS NOT NULL;
      CREATE INDEX IF NOT EXISTS traces_of ON entries (machine) WHERE run IS NULL;
      -- What was refused, for runs that the entry does not name.
      CREATE INDEX IF NOT EXISTS refused_of ON entries (journal, n) WHERE run IS NULL AND path = '/forkex/refused';
      -- Entries that came with two contents, and the runs that either of them is of.
      CREATE TABLE IF NOT EXISTS spoilt (run TEXT NOT NULL, journal TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (run, journal, n)) WITHOUT ROWID;
    `);
  }

  now(): number {
    return this.#clock();
  }

  /**
   * Every worker that ever called, by name, with the last of its journals to call: one whose file was replaced has another
   * journal since, and the one it had stays silent for good.
   */
  workers(): (From & { heard: number })[] {
    return (this.#db.prepare("SELECT worker, journal, MAX(heard) AS heard FROM journals GROUP BY worker ORDER BY worker").all() as unknown as (From & { heard: number })[]).map(({ worker, journal, heard }) => ({ journal, worker, heard }));
  }

  /**
   * Keeps what a worker was told, and says up to which entry nothing is missing. `upto` is the worker's clock at a moment
   * when all it had answered was among these entries or acknowledged before. `last` is the number of its last entry then.
   * Hand-overs may come in any order: this one counts as soon as everything up to that entry is here.
   */
  take({ journal, worker }: From, entries: readonly Entry[], upto?: number, last?: number): { through: number } {
    word(journal, "journal", 128);
    word(worker, "worker");
    if (!Array.isArray(entries)) refuse("entries must be a list");
    if (upto !== undefined) whole(upto, "upto");
    if (last !== undefined) whole(last, "last");
    return once(this.#db, () => {
      this.#db.prepare("INSERT INTO journals (journal, worker, heard) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET worker = excluded.worker, heard = excluded.heard").run(journal, worker, this.#clock());
      const changed = entries.filter((entry) => !this.#keep(journal, entry));
      let { through } = this.#db.prepare("SELECT through FROM journals WHERE journal = ?").get(journal) as { through: number };
      const has = this.#db.prepare("SELECT 1 FROM entries WHERE journal = ? AND n = ?");
      while (has.get(journal, through + 1)) through++;
      this.#db.prepare("UPDATE journals SET through = ? WHERE journal = ?").run(through, journal);
      const all = entries.reduce((most, { n }) => Math.max(most, n), last ?? 0);
      if (upto !== undefined && last === undefined && entries.length === 0) this.#db.prepare("UPDATE journals SET said = MAX(COALESCE(said, 0), ?) WHERE journal = ?").run(upto, journal);
      else if (upto !== undefined) this.#db.prepare("INSERT INTO waiting VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET upto = MAX(upto, excluded.upto)").run(journal, all, upto);
      this.#db.prepare("UPDATE journals SET upto = NULLIF(MAX(COALESCE(upto, -1), COALESCE((SELECT MAX(upto) FROM waiting WHERE journal = ?1 AND n <= ?2), -1)), -1) WHERE journal = ?1").run(journal, through);
      this.#db.prepare("DELETE FROM waiting WHERE journal = ? AND n <= ?").run(journal, through);
      // Those of entries that are here are no more than the entries. Of the others the first stay.
      if (upto !== undefined && all > through && !has.get(journal, all)) {
        const ahead = this.#db.prepare("SELECT n FROM waiting w WHERE journal = ?1 AND NOT EXISTS (SELECT 1 FROM entries e WHERE e.journal = ?1 AND e.n = w.n) ORDER BY n LIMIT -1 OFFSET ?2").all(journal, mostAhead) as { n: number }[];
        for (const { n } of ahead) this.#db.prepare("DELETE FROM waiting WHERE journal = ? AND n = ?").run(journal, n);
      }
      if (changed.length > 0) throw new Refused(`entry ${changed[0]!.n} of the journal ${short(journal)} came before with another content`);
      return { through };
    });
  }
  /** False when the entry is here with another content. */
  #keep(journal: string, entry: Entry): boolean {
    const n = whole(entry?.n, "n", 1), at = whole(entry.at, "at"), machine = word(entry.machine, "machine");
    if (typeof entry.body !== "string") refuse("body must be text");
    const { path, body } = entry, granted = entry.granted === undefined ? "" : entry.granted === null ? "null" : String(whole(entry.granted, "granted"));
    const known = this.#db.prepare("SELECT at, machine, path, body, granted, run FROM entries WHERE journal = ? AND n = ?").get(journal, n) as { at: number; machine: string; path: string; body: string; granted: string; run: string | null } | undefined;
    if (known && known.at === at && known.machine === machine && known.path === path && known.body === body && known.granted === granted) return true;
    let run: string | null = null;
    try {
      if (path === tracesPath) tracesIn(body);
      else if (path === refusedPath) run = refusalIn(body).run ?? null;
      else run = read(path, body).request.run;
    } catch (error) {
      // What came first stays, and is no longer believed, whatever the other one was meant to be.
      if (!known) throw error;
    }
    if (!known) {
      this.#db.prepare("INSERT INTO entries VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(journal, n, at, machine, path, body, granted, run);
      return true;
    }
    for (const either of [known.run, run]) if (either !== null) this.#db.prepare("INSERT OR IGNORE INTO spoilt VALUES (?, ?, ?)").run(either, journal, n);
    return false;
  }

  expect(run: string, machines: readonly Expected[], forking?: string): void {
    this.#ledger.expect(run, machines, forking);
  }
  forking(run: string, forking: Forking): void {
    this.#ledger.forking(run, forking);
  }
  declared(run: string): string[] {
    return this.#ledger.declared(run);
  }
  sources(run: string): Map<string, string> {
    return new Map([...this.report(run).machines].flatMap(({ machine, from }) => (from === null ? [] : [[machine, from] as const])));
  }
  /** What these machines sent, on all workers. */
  deliveries(machines: readonly string[]): { n: number; at: string; machine: string; otlp: string }[] {
    const asked = JSON.stringify(machines), most = this.#limits.perRead ?? 64 * 1024 * 1024, of = `FROM entries WHERE run IS NULL AND path = '${tracesPath}' AND machine IN (SELECT value FROM json_each(?))`;
    const { size } = this.#db.prepare(`SELECT COALESCE(SUM(OCTET_LENGTH(body)), 0) AS size ${of}`).get(asked) as { size: number };
    if (size > most) throw new TooMuch(`these machines sent ${size} bytes of traces, and one read may have ${most}: name fewer machines`);
    const rows = this.#db.prepare(`SELECT at, machine, body ${of} ORDER BY at, journal, n`).all(asked) as { at: number; machine: string; body: string }[];
    return rows.map(({ at, machine, body }, index) => ({ n: index + 1, at: time(at), machine, otlp: body }));
  }

  report(run: string): Collected {
    const journals = new Map((this.#db.prepare(`SELECT journal, worker, through, heard,
      CASE WHEN said > COALESCE(upto, -1) AND through >= (SELECT COALESCE(MAX(n), 0) FROM entries e WHERE e.journal = j.journal) THEN said ELSE upto END AS upto FROM journals j ORDER BY worker, journal`).all() as unknown as Journal[]).map((one) => [one.journal, one]));
    const lines: Line[] = [], machines = new Set(this.declared(run)), needs = new Map<string, number>();
    const need = (journal: string, n: number): void => void needs.set(journal, Math.max(needs.get(journal) ?? 0, n));
    let last = -1, silent = false;
    const refused: Problem[] = [];
    for (const row of this.#db.prepare("SELECT journal, n, at, machine, path, body, granted FROM entries WHERE run = ? ORDER BY journal, n").iterate(run)) {
      const { journal, n, at, machine, path, body, granted } = row as unknown as { journal: string; n: number; at: number; machine: string; path: string; body: string; granted: string };
      need(journal, n);
      if (path === refusedPath) {
        last = Math.max(last, at);
        refused.push({ kind: "missed", detail: refusedText(machine, refusalIn(body)) });
        continue;
      }
      // Nothing, null and 0 are three contents, though the last two both say that it was refused.
      const told = read(path, body), given = granted === "" ? undefined : (JSON.parse(granted) as number | null) || null;
      // Also when another worker took it later: what was refused may have been of another life.
      if (given === null) refused.push({ kind: "missed", detail: `the ${path.slice(path.lastIndexOf("/") + 1)} of ${machine} in entry ${n} of the journal ${short(journal)} was refused, so what it did there is not counted` });
      for (const [seen, k] of Object.entries(told.request.seen ?? {})) if (k > 0) need(seen, k);
      last = Math.max(last, at);
      machines.add(machine);
      const { seen, attempt } = told.request;
      silent ||= seen === undefined || attempt === undefined || (told.path === "/forkex/present" && told.request.granted === undefined);
      if (!isKeptWhole(body)) {
        // No service takes one, but it may be of a version before that.
        refused.push({ kind: "gap", detail: `entry ${n} of the journal ${short(journal)} does not fit: ${unkept}` });
        continue;
      }
      // What comes after a gap is not used: it may rest on what is missing.
      if (n <= journals.get(journal)!.through) lines.push({ ...told, journal, n, at, machine, ...(given === undefined ? {} : { granted: given }) });
    }
    const workers = [...needs].map(([journal, needed]): Heard => {
      const known = journals.get(journal);
      return { journal, worker: known?.worker ?? null, has: known?.through ?? 0, needs: needed, heard: known?.heard ?? null };
    }).sort((one, other) => compare(one.worker ?? "", other.worker ?? "") || compare(one.journal, other.journal));
    const since = (journal: string): boolean => (journals.get(journal)?.upto ?? -1) >= last + apart;

    const said = workers.map(({ journal }) => journals.get(journal)?.upto ?? null);
    const problems: Problem[] = [...refused, ...this.#refusedAtLarge(run, needs, machines)];
    for (const { journal, worker, has, needs: needed, heard } of workers) {
      const name = `${worker ?? "a worker nobody has heard of"}, journal ${short(journal)},`, when = heard === null ? "and has never called" : `and called last at ${time(heard)}`;
      if (has < needed) problems.push({ kind: "absent", detail: `${name} has handed over its ledger up to entry ${has}, and the run needs it up to entry ${needed}, ${when}` });
      else if (!since(journal)) problems.push({ kind: "unheard", detail: `${name} has not said since the run's last entry that this was all, ${when}` });
    }
    for (const { journal, n } of this.#db.prepare("SELECT journal, n FROM spoilt WHERE run = ? ORDER BY journal, n").all(run) as { journal: string; n: number }[]) {
      problems.push({ kind: "conflict", detail: `entry ${n} of the journal ${short(journal)} was handed over twice, with two contents` });
    }
    if (workers.length > mostJournals) problems.push({ kind: "more", detail: `the run went over ${workers.length} journals, and may have ${mostJournals}` });
    if (silent && workers.length > 1) problems.push({ kind: "absent", detail: "a client of this run does not say which workers have answered it, how often it has sent a request, or which calls were registered for it, so it may be used on one worker only" });
    const { ordered, tangled } = inOrder(lines);
    if (tangled) problems.push({ kind: "conflict", detail: "the machines of the run claim to have seen answers that were given only later" });

    const report = this.#replay(run, lines, ordered, problems);
    const all = [...problems, ...report.problems];
    const quiet = [...journals.values()].filter(({ journal }) => last >= 0 && !needs.has(journal) && !since(journal)).map(({ journal, worker, heard }): Quiet => ({ worker, journal, heard }));
    return {
      ...report, operations: report.operations.map((one) => ({ ...one })), epochs: report.epochs.map((one) => ({ ...one })), verdict: all.length === 0 && report.epochs.length > 0 ? "VERIFIED" : "UNVERIFIED",
      problems: listed(all, this.#limits.problems),
      workers, quiet, until: said.length === 0 || said.includes(null) ? null : Math.min(lastDate, ...(said as number[])),
    };
  }
  /** Refusals that name no run. Some say it for all names that begin alike. One that says nothing may be of any run on that worker, or of its machine's. */
  #refusedAtLarge(run: string, needs: ReadonlyMap<string, number>, machines: ReadonlySet<string>): Problem[] {
    const all = this.#db.prepare(`SELECT journal, machine, body FROM entries WHERE run IS NULL AND path = '${refusedPath}' ORDER BY journal, n`).all() as { journal: string; machine: string; body: string }[];
    return all.flatMap(({ journal, machine, body }): Problem[] => {
      const refusal = refusalIn(body), its = refusal.prefix === undefined ? needs.has(journal) || machines.has(machine) : run.startsWith(refusal.prefix);
      return its ? [{ kind: "missed", detail: refusedText(machine, refusal) }] : [];
    });
  }
  /** What the ledger will not take of it is added to the problems. */
  #replay(run: string, all: readonly Line[], ordered: readonly Line[], problems: Problem[]): Report {
    // Asked again on another worker, a claim may get another number. The client goes on with the one it was given last. Of two
    // that say the same attempt, which only two lives do, the choice is by journal and not by whose clock was ahead.
    const latest = new Map<string, Line>(), name = ({ machine, request }: Line & { request: ClaimRequest }): string => JSON.stringify([epochOf(machine, request), request.nonce]);
    for (const line of all) {
      if (line.path !== "/forkex/claim" || line.granted === undefined) continue;
      const before = latest.get(name(line));
      if (!before || (before.granted ?? null) === null || (line.granted !== null && (line.request.attempt ?? 0) >= (before.request.attempt ?? 0))) latest.set(name(line), line);
    }
    const given = new Map<string, Set<number>>();
    for (const line of latest.values()) {
      if (line.path !== "/forkex/claim" || !line.granted) continue;
      const epoch = epochOf(line.machine, line.request);
      given.set(epoch, (given.get(epoch) ?? new Set()).add(line.granted));
    }
    const { lines, unheard } = renumbered(all, ordered, given, (epoch, nonce) => latest.get(JSON.stringify([epoch, nonce]))?.granted, problems);
    // Also those that only a settlement tells of: its claim is missing, and no other line may have its number.
    const taken = new Map([...given].map(([epoch, numbers]) => [epoch, new Set(numbers)]));
    for (const { path, request } of lines) if (path === "/forkex/settle") taken.set(request.epoch, (taken.get(request.epoch) ?? new Set()).add(request.seq));
    const report = this.#ledger.replay(run, new Set(ordered.map(({ journal }) => journal)).size > 1, taken, (tell) => {
      for (const line of lines) {
        const { machine, at, journal, n } = line;
        tell({ journal, n }, at, () => {
          // Without a number the worker answered that it is a copy. When it is none here, something is missing.
          if (line.path === "/forkex/claim") this.#ledger.claim(machine, line.request, latest.get(name(line))?.granted ?? null);
          else if (line.path === "/forkex/settle") this.#ledger.settle(machine, line.request);
          else this.#ledger.present(machine, line.request);
        });
      }
    });
    return { ...report, epochs: report.epochs.map((epoch) => ({ ...epoch, lacks: [...new Set([...epoch.lacks, ...unheard(epoch, report)])].sort((one, other) => one - other) })) };
  }

  close(): void {
    this.#ledger.close();
  }
}

/** What a copy says of the operations of an epoch that is not its own. */
interface Holding { /** How far its own numbers went. */ last: number; named: Set<number>; /** Its numbers that mean another operation here. */ other: Set<number>; highest: number }
/**
 * Two workers can give one claim two numbers, or two claims one number. The machine that claimed goes on with the one it
 * was given last. A copy that read the other answer holds the same call under another number, so here its requests name the
 * operation as its source does. The machine that claimed cannot hold both: if it does, there were two of it.
 * `unheard` are the operations that a copy never heard of, though its numbers go as far as theirs.
 */
function renumbered(all: readonly Line[], ordered: readonly Line[], given: ReadonlyMap<string, ReadonlySet<number>>, numberOf: (epoch: string, nonce: string) => number | null | undefined, problems: Problem[]): { lines: readonly Line[]; unheard: (epoch: Epoch, report: Report) => number[] } {
  const owners = new Map<string, string>(), moved = new Map<string, number | null>(), claims = new Map<string, string>();
  for (const { path, machine, request, granted } of all) {
    if (path === "/forkex/settle") {
      if (request.claim === undefined) continue;
      const key = JSON.stringify([machine, `${request.epoch}#${request.seq}`]), before = claims.get(key) ?? request.claim;
      if (before !== request.claim) problems.push({ kind: "twice", detail: `${machine} reported two calls as ${request.epoch}#${request.seq}, so there were two of this machine` });
      claims.set(key, before);
    } else if (path === "/forkex/claim" && granted) {
      const epoch = epochOf(machine, request), key = `${epoch}#${granted}`, to = numberOf(epoch, request.nonce);
      owners.set(epoch, machine);
      // For a client that does not say which claim it settles. When it can mean more than one, it stays unknown.
      if (to && to !== granted && !given.get(epoch)?.has(granted)) moved.set(key, (moved.get(key) ?? to) === to && moved.get(key) !== null ? to : null);
    }
  }
  const held = new Map<string, Holding>();
  const holding = (machine: string, epoch: string): Holding => {
    const key = JSON.stringify([machine, epoch]), one = held.get(key) ?? { last: 0, named: new Set(), other: new Set(), highest: 0 };
    held.set(key, one);
    return one;
  };
  const numberFor = (machine: string, epoch: string, seq: number): number => {
    const key = `${epoch}#${seq}`, claim = claims.get(JSON.stringify([machine, key])), to = (claim === undefined ? moved.get(key) : numberOf(epoch, claim)) ?? seq;
    if (to !== seq && owners.get(epoch) === machine) return seq;
    const one = holding(machine, epoch);
    one.named.add(to);
    if (to === seq) return seq;
    one.other.add(seq);
    one.highest = Math.max(one.highest, seq, to);
    return to;
  };
  const lines = ordered.map((line): Line => {
    const { machine, request, path } = line;
    const as = (key: string): string => {
      const at = key.lastIndexOf("#"), epoch = key.slice(0, at);
      return `${epoch}#${numberFor(machine, epoch, Number(key.slice(at + 1)))}`;
    };
    const reached = (epoch: string | null, last: number): void => {
      if (epoch !== null) holding(machine, epoch).last = Math.max(holding(machine, epoch).last, last);
    };
    if (path === "/forkex/settle") {
      const { epoch, claim } = request, seq = numberFor(machine, epoch, request.seq), known = claim === undefined ? undefined : numberOf(epoch, claim);
      reached(request.current, request.last);
      if (known && known !== seq) problems.push({ kind: "twice", detail: `${machine} reported as ${epoch}#${request.seq} the call that was last registered for it as ${epoch}#${known}, so there were two of this machine` });
      return { ...line, path, request: { ...request, seq } };
    }
    reached(request.epoch, request.last);
    const open = request.open.map(as);
    if (path === "/forkex/claim") return { ...line, path, request: { ...request, open } };
    if (request.came) reached(request.came.epoch, request.came.last);
    return { ...line, path, request: { ...request, open, ...(request.settling ? { settling: Object.fromEntries(Object.entries(request.settling).map(([key, nonce]) => [as(key), nonce])) } : {}) } };
  });
  return {
    lines,
    unheard: ({ machine, parent }, { operations }) => {
      const one = parent === null ? undefined : held.get(JSON.stringify([machine, parent]));
      if (!one || one.highest === 0) return [];
      return operations.flatMap(({ epoch, seq, from }) => (epoch === parent && from === null && !one.named.has(seq) && (one.other.has(seq) || (seq > one.last && seq < one.highest)) ? [seq] : []));
    },
  };
}

const compare = (one: string, other: string): number => (one < other ? -1 : one > other ? 1 : 0);

/**
 * The entries in an order in which they can have happened: each after those before it in its journal, and after those that
 * its machine had seen the answers of. The same entries always give the same order. `tangled` when there is none.
 */
function inOrder(lines: readonly Line[]): { ordered: Line[]; tangled: boolean } {
  const queues = Map.groupBy(lines, ({ journal }) => journal), next = new Map([...queues.keys()].map((journal) => [journal, 0]));
  const head = (journal: string): Line | undefined => queues.get(journal)?.[next.get(journal)!];
  /** A journal that still has an entry which must come before this one. */
  const blocker = ({ journal, request }: Line): string | undefined => {
    for (const [other, n] of Object.entries(request.seen ?? {})) if (other !== journal && (head(other)?.n ?? Infinity) <= n) return other;
    return undefined;
  };
  const ready = new Set<string>(), waiting = new Map<string, Set<string>>();
  const look = (journal: string): void => {
    const line = head(journal);
    if (!line) return;
    const other = blocker(line);
    if (other === undefined) ready.add(journal);
    else waiting.set(other, (waiting.get(other) ?? new Set()).add(journal));
  };
  const first = (journals: Iterable<string>): string | undefined => {
    let best: Line | undefined;
    for (const journal of journals) {
      const line = head(journal)!;
      if (!best || line.at < best.at || (line.at === best.at && line.journal < best.journal)) best = line;
    }
    return best?.journal;
  };
  for (const journal of queues.keys()) look(journal);
  const ordered: Line[] = [];
  let tangled = false;
  while (ordered.length < lines.length) {
    let journal = first(ready);
    if (journal === undefined) {
      tangled = true;
      journal = first([...queues.keys()].filter((one) => head(one)))!;
      for (const others of waiting.values()) others.delete(journal);
    }
    ready.delete(journal);
    ordered.push(head(journal)!);
    next.set(journal, next.get(journal)! + 1);
    look(journal);
    const others = waiting.get(journal);
    waiting.delete(journal);
    for (const other of others ?? []) look(other);
  }
  return { ordered, tangled };
}
