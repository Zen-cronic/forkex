// The operation ledger. It lives outside every machine, so no Point can copy it.
//
// A machine claims an operation before it runs it. The claim names the epoch the machine believes it is in,
// and the worker says which machine is really asking. A fork carries its source's epoch in memory, so its first
// claim gives it away: the epoch is not its own. It is given a new one, whose parent is the epoch it came from.
// No hook, timer or coordinator has to notice the fork first.
import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";

export type Outcome = "ok" | "error";
/** What a client says so that a run may have several workers. One from before that says none of it. */
export interface Sent {
  /** The highest entry of each worker's journal that answered this memory. */
  seen?: Record<string, number>;
  /** How often this request was sent, this time included. The nonce is the same each time. */
  attempt?: number;
  /** While the epoch has no name: the nonce of the first request that this process sent, which may have begun it. */
  first?: string;
  /** How many closes this memory has begun, the one that says so included. */
  closes?: number;
}
export interface ClaimRequest extends Sent {
  /** The highest number this memory has in the epoch as it sends this. `last` is as it was when the claim was written. */
  had?: number;
  /** The number that this claim was given, when this memory has it for another operation. */
  taken?: number;
  run: string; epoch: string | null; last: number; nonce: string; name: string; input: string; missed: number; open: readonly string[];
}
export interface PresentRequest extends Sent {
  /** How many operations of each epoch were granted to this memory. */
  granted?: Record<string, number>;
  /** The nonces of its claims that got no answer. The ledger may have them all the same. */
  unanswered?: readonly string[];
  /** The nonces of the settlements of those in `open`, as far as they have one. */
  settling?: Record<string, string>;
  run: string; epoch: string | null; last: number; nonce: string; missed: number; open: readonly string[];
  /** Where this memory was when it learned that it is in a copy. Null when it never did. */
  came: { epoch: string; last: number } | null;
}
export type ClaimAnswer = { granted: { epoch: string; seq: number } } | { forked: { epoch: string; parent: string; at: number } };
/** `epoch` and `seq` name the operation. `current` and `last` are where the client believes it is now. */
export interface SettleRequest extends Sent {
  /** The nonce of the claim that this settles. Two workers can give one number to two claims, and two machines can hold one each. */
  claim?: string;
  run: string; epoch: string; seq: number; current: string; last: number; nonce: string; outcome: Outcome; response: string | null }
/** `deferred`: only a ledger that has all of the run can say what it means. */
export type SettleAnswer = { settled: "recorded" | "copy" | "separate" | "unresolved" | "conflict" | "deferred" };

export interface Problem { kind: "unsettled" | "missed" | "uncertain" | "conflict" | "gap" | "silent" | "unexpected" | "undeclared" | "forking" | "unclosed" | "restarted" | "repeated" | "more" | "absent" | "unheard" | "twice"; detail: string }
export interface Epoch { id: string; machine: string; parent: string | null; at: number | null; closed: 0 | 1; operations: number; /** The parent's operations this memory was still waiting to be granted at the capture. */ lacks: number[] }
export interface Operation { epoch: string; seq: number; machine: string; name: string; outcome: Outcome | null; response: string | null; from: string | null }
export interface Report { run: string; verdict: "VERIFIED" | "UNVERIFIED"; count: number; operations: Operation[]; epochs: Epoch[]; problems: Problem[]; /** Those declared, in that order. */ machines: Declared[]; /** Absent only from a report that was recorded before the ledger kept it. */ carried?: Carried[]; /** The workers it was put together from. Only a collector says so. */ workers?: Heard[]; quiet?: Quiet[];
  /** Up to when it speaks, by the workers' clocks: what a machine did later may still be on its way. Null when a worker has not said. */ until?: number | null }
/** A worker that a machine of the run has touched: how far its journal is here, how far the run needs it, and when it last called. */
export interface Heard { journal: string; worker: string | null; has: number; needs: number; heard: number | null }
/** A worker that this run shows nothing of, and that was not heard since the run ended. */
export interface Quiet { journal: string; worker: string | null; heard: number | null }
/** The answer a machine got to an operation that another one claimed. One that gave two different answers is listed with both. */
export interface Carried { machine: string; origin: string; response: string }

/**
 * A machine the run should have. `from` is the machine its Point was taken of, and `at` when that Point was ready, by the
 * worker's clock. `replaces` is the machine it was rolled back from. That is only listed: no count or verdict depends on it.
 */
export type Expected = { machine: string; from: null } | { machine: string; from: string; at: number; replaces?: string };
export interface Declared { machine: string; from: string | null; replaces: string | null }
/** Said before the machines of a fork are made. `count` is how many there will be, and `id` what their declaration names. */
/** An entry of a journal. */
export interface At { journal: string; n: number }
export interface Forking { id: string; source: string; count: number }

export class LedgerError extends Error {}
/** Something is at its limit. What a machine did may go uncounted by this, and nothing else in the ledger says so. */
export class Limited extends LedgerError {}
/** More was asked for than one read may load. */
export class TooMuch extends Limited {}
/** A machine asked for more than it may have. What it said is kept all the same. */
export class Refused extends LedgerError {}
/** The layout of the tables below. A change to them is a new number, and a new file. */
export const schema = 7;
const mostCloses = 10_000;
/** That one run may announce. */
const mostForkings = 10_000;
const shortId = (...parts: string[]): string => createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
const mostTraces = 64 * 1024 * 1024;
/** Traces are in bytes. No machine may fill the worker's disk, and no read may fill its memory. */
export interface Limits { perMachine?: number; perRead?: number; /** That one machine may have, in all runs. */ epochs?: number; /** That one epoch may hold. */ operations?: number; /** That one run keeps. */ problems?: number; /** In bytes: the requests that one machine may have in a worker's journal. */ requests?: number }

/** For a ledger that is not the only one of its runs. */
export interface Part {
  /** The layout of a file that has tables of others too. */
  layout?: number;
  /** By how many milliseconds the clocks of two workers may differ. */
  apart?: number;
}
/** The name of an epoch says whose it is, for a worker that has never heard of it. */
const epochId = (run: string, machine: string, ...parts: string[]): string => `${run}/${machine}/${shortId(...parts)}`;
const machineIn = (run: string, epoch: string): string | undefined => (epoch.startsWith(`${run}/`) ? epoch.slice(run.length + 1, epoch.lastIndexOf("/")) || undefined : undefined);
/** The epoch that a claim is for, when that is the machine's own. */
export const epochOf = (machine: string, { run, epoch, first, nonce }: Pick<ClaimRequest, "run" | "epoch" | "first" | "nonce">): string => epoch ?? epochId(run, machine, machine, first ?? nonce);

/** Whether a text comes back from UTF-8 and from SQLite as it was. Half of a letter comes back as another one, and what follows a NUL is lost. */
export const isKept = (text: string): boolean => text.isWellFormed() && !text.includes("\0");
const counted = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;
const twoAnswers = (machine: string, origin: string): string => `${machine} sent its report of ${origin} with two answers, so there were two of this machine`;
const twoResults = (origin: string): string => `the report of ${origin} was sent with two results`;
const begunElsewhere = (epoch: string): string => `${epoch} was begun on a worker that has not told of it`;
/** The problems of a report, with a line about the rest when there are more than it may list. */
export const listed = (all: readonly Problem[], most = 1_000): Problem[] => (all.length <= most ? [...all] : [...all.slice(0, most), { kind: "more", detail: `the run has ${all.length} problems, and these are the first ${most}` }]);

/** What SQLite says of a value or a row, and not of the file, the disk or the memory: ERROR, TOOBIG, CONSTRAINT, MISMATCH and RANGE. */
const ofValues: ReadonlySet<number> = new Set([1, 18, 19, 20, 25]);
/** Whether an error comes from what a request says. If not, it says nothing of the request, and may be over the next time. */
const isOfRequest = (error: unknown): error is Error => {
  const { code, errcode = 0 } = error as { code?: string; errcode?: number };
  return error instanceof Error && (code === "ERR_SQLITE_ERROR" ? ofValues.has(errcode & 255) : code !== "ERR_INVALID_STATE");
};

/** All of the work is kept, or nothing of it. What is refused as `Refused` is kept too. */
export function once<T>(db: DatabaseSync, work: () => T): T {
  const [begin, end, undo] = db.isTransaction ? ["SAVEPOINT once", "RELEASE once", "ROLLBACK TO once; RELEASE once"] as const : ["BEGIN IMMEDIATE", "COMMIT", "ROLLBACK"] as const;
  db.exec(begin);
  try {
    const answer = work();
    db.exec(end);
    return answer;
  } catch (error) {
    // With a full disk SQLite may have undone everything by itself.
    if (db.isTransaction) db.exec(error instanceof Refused ? end : undo);
    throw error;
  }
}
/** Keeps what it has prepared. */
export class Database extends DatabaseSync {
  readonly #prepared = new Map<string, StatementSync>();
  override prepare(sql: string): StatementSync {
    const known = this.#prepared.get(sql) ?? super.prepare(sql);
    this.#prepared.set(sql, known);
    return known;
  }
  override close(): void {
    // They would keep the closed file in memory.
    this.#prepared.clear();
    super.close();
  }
}

export class Ledger {
  readonly #db: DatabaseSync;
  readonly now: () => number;
  readonly #limits: Required<Limits>;
  /** Set when other workers have a part of its runs. An epoch it never heard of is then no mistake. */
  readonly #part: Part | undefined;
  /** By epoch, the numbers that workers have given to claims. Set while a run is put together from their journals. */
  #given: ReadonlyMap<string, ReadonlySet<number>> | undefined;
  /** In a replay, by epoch, the first entry of each journal in which its machine said something of it. */
  readonly #touched = new Map<string, Map<string, number>>();
  /** The time of what is told now, if that is not the clock's. */
  #at: number | undefined;
  /** In a replay, whether the run was on several workers. */
  #several = false;
  /** In a replay, settlements of operations that were not claimed yet, and when they were told. */
  #early: { machine: string; request: SettleRequest; entry: At; at: number }[] | undefined;
  /** In a replay, by machine and epoch, the highest operation of that epoch that a fork says it carries. */
  readonly #carried = new Map<string, { machine: string; parent: string; at: number }>();
  /** In a replay over several workers, the results that came under one nonce for one operation: by the machine that sent them. */
  readonly #results = new Map<string, { origin: string; owner: string; by: Map<string, Set<string>> }>();
  /** In a replay over several workers, by epoch, the answers to operations of others that it settled. Of two forks with one answer, the first has its line. */
  readonly #answers = new Map<string, Set<string>>();
  /** In a replay, the closes that say how often they were sent, and whether each of its requests named an epoch of its own machine. */
  readonly #closed = new Map<number, { nonce: string; own: boolean }>();
  /** The entry that the next request is, for a ledger whose requests are in journals. */
  entry: At | undefined;

  constructor(path: string | DatabaseSync, now: () => number = Date.now, { perMachine = mostTraces, perRead = mostTraces, epochs = 1_000, operations = 100_000, problems = 1_000, requests = 2 ** 30 }: Limits = {}, part?: Part) {
    this.now = now;
    this.#limits = { perMachine, perRead, epochs, operations, problems, requests };
    this.#part = part;
    this.#db = typeof path === "string" ? new Database(path) : path;
    const { tables } = this.#db.prepare("SELECT COUNT(*) AS tables FROM sqlite_master").get() as { tables: number };
    const { user_version: found } = this.#db.prepare("PRAGMA user_version").get() as { user_version: number };
    const layout = part?.layout ?? schema;
    if (tables > 0 && found !== layout) throw new LedgerError(`${typeof path === "string" ? path : this.#db.location()} holds a ledger of layout ${found}, and this one is ${layout}: give it a file of its own`);
    this.#db.exec(`PRAGMA user_version = ${layout}`);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ${part ? "OFF" : "ON"};
      CREATE TABLE IF NOT EXISTS epochs (
        id TEXT PRIMARY KEY, run TEXT NOT NULL, machine TEXT NOT NULL, parent TEXT REFERENCES epochs(id), at INTEGER,
        nonce TEXT, made INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0, UNIQUE (run, machine, parent));
      CREATE INDEX IF NOT EXISTS epochs_of ON epochs (machine);
      CREATE TABLE IF NOT EXISTS operations (
        epoch TEXT NOT NULL REFERENCES epochs(id), seq INTEGER NOT NULL, nonce TEXT NOT NULL, name TEXT NOT NULL, input TEXT NOT NULL,
        outcome TEXT, response TEXT, settle_nonce TEXT, origin TEXT,
        PRIMARY KEY (epoch, seq), UNIQUE (epoch, nonce));
      CREATE UNIQUE INDEX IF NOT EXISTS one_per_answer ON operations (origin, response);
      -- Operations a fork found unsettled in its memory: it may have done them again, until it says what came of them.
      CREATE TABLE IF NOT EXISTS held (run TEXT NOT NULL, machine TEXT NOT NULL, origin TEXT NOT NULL, settled INTEGER NOT NULL, response TEXT, PRIMARY KEY (run, machine, origin));
      -- The first answer to such an operation that differs from the one in held. Only listed, never judged by.
      CREATE TABLE IF NOT EXISTS differing (run TEXT NOT NULL, machine TEXT NOT NULL, origin TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY (run, machine, origin));
      -- Operations of its parent whose claim a fork sent again: it never heard that they were granted. Only listed, never judged by.
      CREATE TABLE IF NOT EXISTS lacks (epoch TEXT NOT NULL REFERENCES epochs(id), seq INTEGER NOT NULL, PRIMARY KEY (epoch, seq));
      -- The closes each machine has sent, and the epoch each was answered with, so that one arriving again is known.
      CREATE TABLE IF NOT EXISTS closes (machine TEXT NOT NULL, run TEXT NOT NULL, nonce TEXT NOT NULL, epoch TEXT NOT NULL, PRIMARY KEY (machine, run, nonce));
      CREATE TABLE IF NOT EXISTS problems (run TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, UNIQUE (run, kind, detail));
      CREATE TABLE IF NOT EXISTS expected (run TEXT NOT NULL, machine TEXT NOT NULL, source TEXT, at INTEGER, forking TEXT, replaces TEXT, PRIMARY KEY (run, machine));
      -- Forks announced before their machines were made. One is fulfilled when expected machines name it.
      CREATE TABLE IF NOT EXISTS forkings (run TEXT NOT NULL, id TEXT NOT NULL, source TEXT NOT NULL, count INTEGER NOT NULL, PRIMARY KEY (run, id));
      CREATE TABLE IF NOT EXISTS deliveries (n INTEGER PRIMARY KEY, at TEXT NOT NULL, machine TEXT NOT NULL, otlp TEXT NOT NULL);
      -- The tables from here on are made in a file of this layout that does not have them yet.
      -- Every request that says how often it was sent. The same one twice comes from two lives of a machine.
      CREATE TABLE IF NOT EXISTS attempts (run TEXT NOT NULL, machine TEXT NOT NULL, nonce TEXT NOT NULL, attempt INTEGER NOT NULL, PRIMARY KEY (run, machine, nonce, attempt)) WITHOUT ROWID;
      -- Operations that were claimed after the machine had begun to close, and how many closes it had begun by then.
      CREATE TABLE IF NOT EXISTS reopened (epoch TEXT NOT NULL, nonce TEXT NOT NULL, closes INTEGER NOT NULL, PRIMARY KEY (epoch, nonce)) WITHOUT ROWID;
      -- Operations that a machine closed with and had not settled, with the nonce of the settlement if there was one.
      CREATE TABLE IF NOT EXISTS owed (run TEXT NOT NULL, machine TEXT NOT NULL, origin TEXT NOT NULL, nonce TEXT NOT NULL, PRIMARY KEY (run, machine, origin, nonce)) WITHOUT ROWID;
      -- What each close says that its machine was granted (null if it does not say), and the requests that brought it.
      CREATE TABLE IF NOT EXISTS closings (id INTEGER PRIMARY KEY, run TEXT NOT NULL, machine TEXT NOT NULL, nonce TEXT NOT NULL, epoch TEXT NOT NULL, closes INTEGER NOT NULL, granted TEXT NOT NULL, unanswered TEXT NOT NULL, seen TEXT);
      CREATE INDEX IF NOT EXISTS closings_of ON closings (run, machine, nonce);
      CREATE TABLE IF NOT EXISTS arrivals (closing INTEGER NOT NULL, journal TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (closing, journal, n)) WITHOUT ROWID;
      -- Operations of a client that does not count its closes, when it had closed before: what its claim had seen, and the last close there was.
      CREATE TABLE IF NOT EXISTS followed (epoch TEXT NOT NULL, nonce TEXT NOT NULL, seen TEXT, after INTEGER NOT NULL, PRIMARY KEY (epoch, nonce)) WITHOUT ROWID;
      -- The closes that closed an epoch since its last claim, and whether each named an epoch of its own machine. An empty
      -- nonce is of a client that does not say how often it sends a request.
      CREATE TABLE IF NOT EXISTS closers (epoch TEXT NOT NULL, nonce TEXT NOT NULL, own INTEGER NOT NULL, PRIMARY KEY (epoch, nonce)) WITHOUT ROWID;
      -- What the first request of each close said, as a hash: another one under that nonce that says something else is of another close.
      CREATE TABLE IF NOT EXISTS contents (run TEXT NOT NULL, machine TEXT NOT NULL, nonce TEXT NOT NULL, content TEXT NOT NULL, PRIMARY KEY (run, machine, nonce)) WITHOUT ROWID;
      -- Further answers that a machine gave to a call of its own. A copy that has one of them made no other request.
      CREATE TABLE IF NOT EXISTS disputed (origin TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY (origin, response)) WITHOUT ROWID;
      -- Every answer that a copy gave to a call of another machine, also one that is no line of its own, with the settlement's nonce.
      CREATE TABLE IF NOT EXISTS answered (run TEXT NOT NULL, machine TEXT NOT NULL, origin TEXT NOT NULL, nonce TEXT NOT NULL, response TEXT NOT NULL, PRIMARY KEY (run, machine, origin, nonce, response)) WITHOUT ROWID;
    `);
  }

  #once<T>(work: () => T): T {
    return once(this.#db, work);
  }
  /** The machine an epoch belongs to, if the run has that epoch. */
  #machineOf(run: string, id: string): string | undefined {
    const epoch = this.#db.prepare("SELECT machine FROM epochs WHERE run = ? AND id = ?").get(run, id) as { machine: string } | undefined;
    return epoch?.machine ?? (this.#part && machineIn(run, id));
  }
  #epoch(run: string, id: string): { id: string; machine: string } {
    const machine = this.#machineOf(run, id);
    if (machine === undefined) throw new LedgerError(`run ${run} has no epoch ${id}`);
    return { id, machine };
  }
  /** The machine goes on here in an epoch of its own that another worker made. */
  #adopt(run: string, machine: string, id: string): void {
    this.#touch(id);
    if (!this.#part || this.#db.prepare("SELECT 1 FROM epochs WHERE id = ?").get(id)) return;
    this.#makeEpoch(run, machine, { id });
    if (!this.#given) this.#problem(run, "gap", begunElsewhere(id));
  }
  #time(): number {
    return this.#at ?? this.now();
  }
  #touch(epoch: string): void {
    if (!this.#given || !this.entry) return;
    const { journal, n } = this.entry, its = this.#touched.get(epoch) ?? new Map<string, number>();
    this.#touched.set(epoch, its.set(journal, Math.min(n, its.get(journal) ?? n)));
  }
  #next(epoch: string): number {
    return (this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS last FROM operations WHERE epoch = ?").get(epoch) as { last: number }).last + 1;
  }
  #problem(run: string, kind: Problem["kind"], detail: string): void {
    const { kept, known } = this.#db.prepare("SELECT COUNT(*) AS kept, TOTAL(kind = ? AND detail = ?) AS known FROM problems WHERE run = ?").get(kind, detail, run) as { kept: number; known: number };
    const most = this.#limits.problems;
    if (known || kept > most) return;
    this.#db.prepare("INSERT INTO problems VALUES (?, ?, ?)").run(run, ...(kept < most ? [kind, detail] as const : ["more", `the run has more problems than the ${most} it keeps`] as const));
  }
  /** Work the ledger refuses goes on uncounted, so the run may not be vouched for. */
  #refuse(run: string, what: string): never {
    this.#problem(run, "missed", `${what}, so what it does there is not counted`);
    throw new Refused(what);
  }
  /** The number of an epoch's next operation, if it may have one more. Another worker may have given those up to `last`. */
  #room(run: string, epoch: string, last = 0, seq = Math.max(this.#next(epoch), this.#part ? last + 1 : 0)): number {
    if (!this.#given && seq > this.#limits.operations) this.#refuse(run, `${epoch} has all the calls it may have`);
    return seq;
  }
  #makeEpoch(run: string, machine: string, epoch: { id: string; parent?: string; at?: number; nonce?: string }): void {
    this.#touch(epoch.id);
    const { had } = this.#db.prepare("SELECT COUNT(*) AS had FROM epochs WHERE machine = ?").get(machine) as { had: number };
    if (!this.#given && had >= this.#limits.epochs) {
      const what = `${machine} has all the epochs it may have`;
      // A note in every run it cares to name would have no limit, and a run nobody has been heard in is not vouched for anyway.
      if (!this.#db.prepare("SELECT 1 FROM epochs WHERE run = ? UNION ALL SELECT 1 FROM expected WHERE run = ?").get(run, run)) throw new Limited(what);
      this.#refuse(run, what);
    }
    this.#db.prepare("INSERT INTO epochs (id, run, machine, parent, at, nonce, made) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(epoch.id, run, machine, epoch.parent ?? null, epoch.at ?? null, epoch.nonce ?? null, this.#time());
  }
  /** A fork's memory may reach further than the request that made its epoch says: that can be older than the capture. Only listed, never judged by. */
  #reached(run: string, machine: string, { epoch, last }: { epoch: string; last: number }): void {
    this.#db.prepare("UPDATE epochs SET at = MAX(at, MIN(?, (SELECT COALESCE(MAX(seq), 0) FROM operations WHERE epoch = ?))) WHERE run = ? AND machine = ? AND parent = ?")
      .run(last, epoch, run, machine, epoch);
  }
  /** An operation that a fork carries or has settled was in its memory, though its grant may have been read long after the capture. */
  #carries(run: string, machine: string, origin: string): void {
    const at = origin.lastIndexOf("#"), last = Number(origin.slice(at + 1));
    if (Number.isSafeInteger(last)) this.#reached(run, machine, { epoch: origin.slice(0, at), last });
  }
  /** The number of a line that no claim asked for: one that no worker has given to a claim, or will. */
  #between(run: string, epoch: string): number {
    if (!this.#given) return this.#room(run, epoch);
    const given = this.#given.get(epoch), used = this.#db.prepare("SELECT 1 FROM operations WHERE epoch = ? AND seq = ?");
    let seq = 1;
    while (given?.has(seq) || used.get(epoch, seq)) seq++;
    return this.#room(run, epoch, 0, seq);
  }
  /** A client from before `seen` cannot say that it was on another worker. A number that nobody here gave says it for it. */
  #elsewhere(run: string, machine: string, epoch: string, { last, seen }: { last: number; seen?: Record<string, number> }): void {
    if (this.#part && seen === undefined && last >= this.#next(epoch)) this.#problem(run, "gap", `${machine} has call ${last} of ${epoch}, which was registered on a worker that has not told of it`);
  }
  /** Several workers may have heard of one epoch. It began when the first of them did. */
  #began(id: string): void {
    if (this.#part) this.#db.prepare("UPDATE epochs SET made = MIN(made, ?) WHERE id = ?").run(this.#time(), id);
  }
  /** Notes a request that says how often it was sent. No client sends one twice under one number. */
  #sent(machine: string, { run, nonce, attempt }: { run: string; nonce: string; attempt?: number }): void {
    if (attempt === undefined) return;
    const { changes } = this.#db.prepare("INSERT OR IGNORE INTO attempts VALUES (?, ?, ?, ?)").run(run, machine, nonce, attempt);
    if (changes === 0) this.#problem(run, "twice", `${machine} sent its request ${nonce.slice(0, 8)} twice as number ${attempt}, so there were two of this machine`);
  }
  /** Notes what a close says that anything is judged by. If two of its requests differ in that, which of them counts would depend on their order. */
  #says(machine: string, { run, nonce, attempt, epoch, closes, granted = {}, settling = {}, unanswered = [] }: PresentRequest): void {
    if (attempt === undefined) return;
    const sorted = (all: object): unknown[] => Object.entries(all).sort(([one], [other]) => (one < other ? -1 : 1));
    const content = shortId(JSON.stringify([epoch, closes ?? null, sorted(granted), sorted(settling), [...unanswered].sort()]));
    const { content: first } = this.#db.prepare("INSERT INTO contents VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET content = content RETURNING content").get(run, machine, nonce, content) as { content: string };
    if (first !== content) this.#problem(run, "conflict", `${machine} sent its close ${nonce.slice(0, 8)} with two contents`);
  }
  /** The epoch of a machine that came from `parent`, made the first time it is asked for. */
  #branch(run: string, machine: string, parent: string, at: number): { id: string; at: number } {
    const known = this.#db.prepare("SELECT id, at FROM epochs WHERE run = ? AND machine = ? AND parent = ?").get(run, machine, parent) as { id: string; at: number } | undefined;
    if (this.#given) {
      const key = JSON.stringify([machine, parent]);
      this.#carried.set(key, { machine, parent, at: Math.max(at, this.#carried.get(key)?.at ?? 0) });
    }
    if (known) {
      this.#touch(known.id);
      this.#began(known.id);
      this.#reached(run, machine, { epoch: parent, last: at });
      return known;
    }
    if (!this.#given) this.#within(run, machine, parent, at);
    const id = epochId(run, machine, parent, machine);
    // It may be here already, taken up from another worker without a word of where it came from.
    if (this.#part && this.#db.prepare("SELECT 1 FROM epochs WHERE id = ?").get(id)) this.#db.prepare("UPDATE epochs SET parent = ?, at = ?, made = MIN(made, ?) WHERE id = ?").run(parent, at, this.#time(), id);
    else this.#makeEpoch(run, machine, { id, parent, at });
    // It may have said what it carries before it had this epoch.
    for (const { origin } of this.#db.prepare("SELECT origin FROM held WHERE run = ? AND machine = ?").all(run, machine) as { origin: string }[]) this.#carries(run, machine, origin);
    return { id, at };
  }

  /** A fork cannot carry more of its source's operations than there are. */
  #within(run: string, machine: string, parent: string, at: number): void {
    if (at >= this.#next(parent) && this.#db.prepare("SELECT 1 FROM epochs WHERE id = ?").get(parent)) this.#problem(run, "gap", `${machine} remembers call ${at} of ${parent}, which was never registered`);
  }

  /** A process with no epoch yet begins one. One restarted in the same machine begins another. */
  #begin(machine: string, request: Pick<ClaimRequest, "run" | "epoch" | "first" | "nonce">): string {
    const id = epochOf(machine, request);
    this.#touch(id);
    if (this.#db.prepare("SELECT 1 FROM epochs WHERE id = ?").get(id)) {
      this.#began(id);
      if (this.#given) this.#db.prepare("UPDATE epochs SET nonce = COALESCE(nonce, ?) WHERE id = ?").run(request.first ?? request.nonce, id);
    }
    else this.#makeEpoch(request.run, machine, { id, nonce: request.first ?? request.nonce });
    return id;
  }
  /** Notes what a fork carries unsettled. Its own operations need no note: the ledger has them unsettled already. */
  #hold(run: string, machine: string, open: readonly string[]): void {
    for (const origin of open) {
      const owner = this.#machineOf(run, origin.slice(0, origin.lastIndexOf("#")));
      if (owner === undefined) this.#problem(run, "gap", `${machine} remembers ${origin}, which was never registered`);
      else if (owner !== machine) {
        const { changes } = this.#db.prepare("INSERT OR IGNORE INTO held (run, machine, origin, settled) VALUES (?, ?, ?, 0)").run(run, machine, origin);
        if (changes > 0) this.#carries(run, machine, origin);
      }
    }
  }

  /**
   * `machine` is what the worker says, never what the caller says. In a replay, `number` is what a worker gave when it was
   * asked, or null when it refused.
   */
  claim(machine: string, request: ClaimRequest, number?: number | null): ClaimAnswer {
    return this.#once(() => {
      this.#sent(machine, request);
      this.#hold(request.run, machine, request.open);
      let epoch: string;
      if (request.epoch === null) epoch = this.#begin(machine, request);
      else {
        const claimed = this.#epoch(request.run, request.epoch);
        if (claimed.machine !== machine) {
          const branch = this.#branch(request.run, machine, claimed.id, request.last);
          this.#db.prepare("INSERT OR IGNORE INTO lacks SELECT ?, seq FROM operations WHERE epoch = ? AND nonce = ?").run(branch.id, claimed.id, request.nonce);
          return { forked: { epoch: branch.id, parent: claimed.id, at: branch.at } };
        }
        epoch = claimed.id;
        this.#adopt(request.run, machine, epoch);
        this.#elsewhere(request.run, machine, epoch, request);
      }
      if (request.missed > 0) this.#problem(request.run, "missed", `${counted(request.missed, "call")} of ${epoch} ran with the ledger out of reach`);
      // The same claim sent twice by a retrying client is one operation.
      const again = this.#db.prepare("SELECT seq FROM operations WHERE epoch = ? AND nonce = ?").get(epoch, request.nonce) as { seq: number } | undefined;
      const last = Math.max(request.last, request.had ?? 0);
      if (again && request.taken === again.seq && this.#part && !this.#given) {
        // Another worker has given this number too, and the machine heard that one first.
        again.seq = this.#room(request.run, epoch, last);
        this.#db.prepare("UPDATE operations SET seq = ? WHERE epoch = ? AND nonce = ?").run(again.seq, epoch, request.nonce);
      }
      if (again) return { granted: { epoch, seq: again.seq } };
      if (number === null) this.#refuse(request.run, `a worker refused to register a call of ${epoch}`);
      let seq = this.#room(request.run, epoch, last, number);
      if (this.#given && this.#db.prepare("SELECT 1 FROM operations WHERE epoch = ? AND seq = ?").get(epoch, seq)) {
        this.#problem(request.run, "twice", `${machine} was given the number ${seq} of ${epoch} for two calls, so there were two of this machine`);
        seq = this.#between(request.run, epoch);
      }
      this.#db.prepare("INSERT INTO operations (epoch, seq, nonce, name, input) VALUES (?, ?, ?, ?, ?)").run(epoch, seq, request.nonce, request.name, request.input);
      if (request.closes) this.#db.prepare("INSERT INTO reopened VALUES (?, ?, ?)").run(epoch, request.nonce, request.closes);
      else if (request.closes === undefined) {
        this.#db.prepare("INSERT INTO followed SELECT ?, ?, ?, MAX(id) FROM closings WHERE run = ? AND machine = ? HAVING MAX(id) IS NOT NULL")
          .run(epoch, request.nonce, request.seen ? JSON.stringify(request.seen) : null, request.run, machine);
      }
      this.#db.prepare("UPDATE epochs SET closed = 0 WHERE id = ?").run(epoch);
      this.#db.prepare("DELETE FROM closers WHERE epoch = ?").run(epoch);
      return { granted: { epoch, seq } };
    });
  }

  /** A machine says it is done, and hands over what it could not settle. Silence never counts as done. */
  present(machine: string, request: PresentRequest): { epoch: string } {
    return this.#once(() => {
      this.#sent(machine, request);
      this.#says(machine, request);
      this.#hold(request.run, machine, request.open);
      if (request.came) this.#reached(request.run, machine, request.came);
      const again = this.#db.prepare("SELECT epoch FROM closes WHERE machine = ? AND run = ? AND nonce = ?").get(machine, request.run, request.nonce) as { epoch: string } | undefined;
      const own = request.epoch !== null && this.#machineOf(request.run, request.epoch) === machine;
      let epoch: string;
      if (again) epoch = again.epoch;
      else if (request.epoch === null) epoch = this.#begin(machine, request);
      else {
        const claimed = this.#epoch(request.run, request.epoch);
        if (own) {
          this.#adopt(request.run, machine, claimed.id);
          this.#elsewhere(request.run, machine, claimed.id, request);
        }
        epoch = own ? claimed.id : this.#branch(request.run, machine, claimed.id, request.last).id;
      }
      if (request.missed > 0) this.#problem(request.run, "missed", `${counted(request.missed, "call")} of ${epoch} ran with the ledger out of reach`);
      const arrives = (id: number | bigint): void => {
        if (this.entry) this.#db.prepare("INSERT OR IGNORE INTO arrivals VALUES (?, ?, ?)").run(id, this.entry.journal, this.entry.n);
      };
      // A close that arrives again closes nothing: the machine may have worked since, under any of its epochs.
      if (again) {
        const known = this.#db.prepare("SELECT id FROM closings WHERE run = ? AND machine = ? AND nonce = ?").get(request.run, machine, request.nonce) as { id: number } | undefined;
        if (known) arrives(known.id);
        const before = known && this.#closed.get(known.id);
        if (before && !own) before.own = false;
        return { epoch };
      }
      const { had } = this.#db.prepare("SELECT COUNT(*) AS had FROM closes WHERE machine = ?").get(machine) as { had: number };
      if (!this.#given && had >= mostCloses) throw new Refused(`${machine} has sent all the closes it may`);
      this.#db.prepare("INSERT INTO closes VALUES (?, ?, ?, ?)").run(machine, request.run, request.nonce, epoch);
      if (request.settling) {
        const owe = this.#db.prepare("INSERT OR IGNORE INTO owed VALUES (?, ?, ?, ?)");
        for (const origin of request.open) owe.run(request.run, machine, origin, request.settling[origin] ?? "");
      }
      if (request.granted || request.closes) {
        const { lastInsertRowid: id } = this.#db.prepare("INSERT INTO closings (run, machine, nonce, epoch, closes, granted, unanswered, seen) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
          .run(request.run, machine, request.nonce, epoch, request.closes ?? 0, JSON.stringify(request.granted ?? null), JSON.stringify(request.unanswered ?? []), request.seen ? JSON.stringify(request.seen) : null);
        arrives(id);
        if (this.#given && request.attempt !== undefined) this.#closed.set(Number(id), { nonce: request.nonce, own });
        // In a replay, what it knows of may still come.
        if (this.#given && request.granted) return { epoch };
      }
      // One process can hold several epochs: a fork of a fork may have finished work under its grandparent's and its
      // parent's. They share a root, and it is done with all of them. Another process in the machine has another root.
      const held = this.#db.prepare(`WITH RECURSIVE
        up (id, parent) AS (SELECT id, parent FROM epochs WHERE id = ? UNION SELECT e.id, e.parent FROM epochs e JOIN up ON e.id = up.parent),
        tree (id) AS (SELECT id FROM up WHERE parent IS NULL UNION SELECT e.id FROM epochs e JOIN tree ON e.parent = tree.id)
        SELECT id FROM epochs WHERE machine = ? AND id IN (SELECT id FROM tree)`).all(epoch, machine) as { id: string }[];
      if (!this.#knows(request, epoch, held)) return { epoch };
      for (const { id } of held) {
        this.#db.prepare("UPDATE epochs SET closed = 1 WHERE id = ?").run(id);
        // The machine may be declared as a fork only later, so what this close is worth is a matter of the report.
        this.#db.prepare("INSERT OR IGNORE INTO closers VALUES (?, ?, ?)").run(id, request.attempt === undefined ? "" : request.nonce, own ? 1 : 0);
      }
      return { epoch };
    });
  }
  /**
   * Whether a close may be one from before its machine was forked. Such a one says nothing of what the fork did. Its source
   * has sent it too, unless that got lost. Then the fork, which does not know yet that it is one, never sent it as the first time.
   */
  #inherited(run: string, machine: string, { nonce, own }: { nonce: string; own: boolean }): boolean {
    const declared = this.#db.prepare("SELECT source FROM expected WHERE run = ? AND machine = ? AND source IS NOT NULL"), told = this.#db.prepare("SELECT parent FROM epochs WHERE run = ? AND machine = ? AND parent IS NOT NULL");
    const known = new Set([machine]);
    for (const one of known) {
      for (const { source } of declared.all(run, one) as { source: string }[]) known.add(source);
      for (const { parent } of told.all(run, one) as { parent: string }[]) known.add(this.#machineOf(run, parent) ?? machine);
    }
    known.delete(machine);
    if (known.size === 0) return false;
    if (!own && !this.#db.prepare("SELECT 1 FROM attempts WHERE run = ? AND machine = ? AND nonce = ? AND attempt = 1").get(run, machine, nonce)) return true;
    const sent = this.#db.prepare("SELECT 1 FROM closes WHERE machine = ? AND run = ? AND nonce = ?");
    return [...known].some((source) => sent.get(source, run, nonce));
  }
  /** Whether a machine that closes knows of every claim the ledger has of it. If not, it has worked since, or another life of it has. */
  #knows({ epoch: asked, last, granted }: PresentRequest, epoch: string, held: readonly { id: string }[]): boolean {
    if (!granted) {
      const { claimed } = this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS claimed FROM operations WHERE epoch = ? AND origin IS NULL").get(epoch) as { claimed: number };
      return claimed <= (epoch === asked ? last : 0);
    }
    const claims = this.#db.prepare("SELECT COUNT(*) AS had FROM operations WHERE epoch = ? AND origin IS NULL");
    return held.every(({ id }) => (claims.get(id) as { had: number }).had === (granted[id] ?? 0));
  }

  /**
   * Holds every close against all claims of its machine, in whatever order they came. A close knows of those that its
   * process made before it. Those begun after it say so, and those without an answer it names itself. Any more are of
   * another life of the machine. `closed` are the epochs that a close knew all of, which only a replay asks.
   */
  #closings(run: string, epochs: readonly Epoch[]): { problems: Problem[]; closed: ReadonlySet<string> } {
    const problems = new Map<string, Problem>(), closed = new Set<string>(), parents = new Map(epochs.map(({ id, parent }) => [id, parent])), made = new Map<string, Claims>();
    const rootOf = (id: string): string => {
      const up = new Set([id]);
      for (let at = parents.get(id); at && !up.has(at); at = parents.get(at)) up.add(at);
      return [...up].at(-1)!;
    };
    const roots = new Map(epochs.map(({ id }) => [id, rootOf(id)])), treeOf = Map.groupBy(epochs, ({ id, machine }) => JSON.stringify([machine, roots.get(id)]));
    const claimsOf = (epoch: string): Claims => {
      const known = made.get(epoch) ?? new Claims(this.#db.prepare(`SELECT o.nonce, r.closes, f.seen, f.after FROM operations o
        LEFT JOIN reopened r ON r.epoch = o.epoch AND r.nonce = o.nonce LEFT JOIN followed f ON f.epoch = o.epoch AND f.nonce = o.nonce WHERE o.epoch = ? AND o.origin IS NULL`).all(epoch) as unknown as Claimed[]);
      made.set(epoch, known);
      return known;
    };
    const arrivals = this.#db.prepare("SELECT journal, n FROM arrivals WHERE closing = ? ORDER BY journal, n");
    // The closes of each process so far: which there were by its own count, and the last one.
    const lives = new Map<string, { counts: Set<number>; before: Closing | undefined }>();
    for (const row of this.#db.prepare("SELECT id, machine, epoch, closes, granted, unanswered, seen FROM closings WHERE run = ? ORDER BY id").iterate(run)) {
      const { id, machine, epoch, closes, granted, unanswered, seen } = row as unknown as { id: number; machine: string; epoch: string; closes: number; granted: string; unanswered: string; seen: string | null };
      const its = JSON.parse(granted) as Record<string, number> | null, lost = JSON.parse(unanswered) as string[], had = seen === null ? undefined : JSON.parse(seen) as Record<string, number>;
      const close: Closing = { id, closes, arrivals: arrivals.all(id) as unknown as At[] }, tree = treeOf.get(JSON.stringify([machine, roots.get(epoch)])) ?? [];
      const key = JSON.stringify([machine, roots.get(epoch)]), one = lives.get(key) ?? { counts: new Set<number>(), before: undefined };
      const two = (detail: string): void => void problems.set(key, { kind: "twice", detail: `${machine} sent two closes ${detail} two of this machine` });
      if (closes > 0 && one.counts.has(closes)) two(`that both say they are its close number ${closes}, so there were`);
      // Without their numbers, one that has not seen the answer to the other may be of another life. On one worker that stays unsaid.
      else if (this.#several && one.before && (closes === 0 || one.before.closes === 0) && !one.before.arrivals.some(({ journal, n }) => (had?.[journal] ?? 0) >= n)) two("that do not say which came first, so there may have been");
      if (closes > 0) one.counts.add(closes);
      lives.set(key, { ...one, before: close });
      if (!its) continue;
      let knows = true;
      for (const { id: one } of tree) {
        const claims = claimsOf(one), knew = its[one] ?? 0;
        if (claims.count === knew) continue;
        knows = false;
        // Most often there is only work that was begun after it.
        const before = claims.count > knew ? claims.count - claims.begunAfter(close, lost) : 0;
        if (before > knew) problems.set(one, { kind: "twice", detail: `${machine} knew of ${counted(knew, "call")} of ${one} when it closed, and the ledger has ${before}, so there were two of this machine` });
      }
      if (!knows || !this.#given) continue;
      const sent = this.#closed.get(id);
      if (sent && this.#inherited(run, machine, sent)) continue;
      // An epoch without an operation counts as closed only if the close can know that it is there.
      for (const { id: one } of tree) if (claimsOf(one).count > 0 || one === epoch || this.#knewOf(one, close, had)) closed.add(one);
    }
    return { problems: [...problems.values()], closed };
  }
  #knewOf(epoch: string, { arrivals }: Closing, seen: Record<string, number> | undefined): boolean {
    for (const [journal, n] of this.#touched.get(epoch) ?? []) {
      if (seen ? (seen[journal] ?? 0) >= n : arrivals.some((at) => at.journal === journal && at.n >= n)) return true;
    }
    return false;
  }

  settle(machine: string, request: SettleRequest): SettleAnswer {
    return this.#once(() => {
      this.#sent(machine, request);
      const answer = this.#settle(machine, request);
      // Last, because a refusal keeps what was written before it: refused, the machine has not said what came of its copy.
      if (this.#epoch(request.run, request.epoch).machine !== machine) {
        const origin = `${request.epoch}#${request.seq}`, response = request.response && isKept(request.response) ? request.response : null;
        // The first answer stays, so that one arriving again changes nothing.
        this.#db.prepare("INSERT INTO held VALUES (?, ?, ?, 1, ?) ON CONFLICT DO UPDATE SET settled = 1, response = COALESCE(response, excluded.response)")
          .run(request.run, machine, origin, response);
        this.#db.prepare("INSERT OR IGNORE INTO differing SELECT run, machine, origin, ? FROM held WHERE run = ? AND machine = ? AND origin = ? AND response <> ?")
          .run(response, request.run, machine, origin, response);
        this.#carries(request.run, machine, origin);
      }
      return answer;
    });
  }
  #settle(machine: string, request: SettleRequest): SettleAnswer {
    const epoch = this.#epoch(request.run, request.epoch);
    const found = this.#db.prepare("SELECT * FROM operations WHERE epoch = ? AND seq = ?").get(epoch.id, request.seq) as
      { name: string; input: string; outcome: Outcome | null; response: string | null; settle_nonce: string | null } | undefined;
    if (!found) {
      if (!this.#part) throw new LedgerError(`call ${request.epoch}#${request.seq} was never registered`);
      if (this.#early) {
        // Another worker may have been told of the claim, and nothing that is here says which came first.
        this.#early.push({ machine, request, entry: this.entry!, at: this.#time() });
        return { settled: "deferred" };
      }
      this.#problem(request.run, "gap", `${machine} said what came of ${request.epoch}#${request.seq}, and the worker that registered it has not told of it`);
      return { settled: "deferred" };
    }
    // Two of those that are not kept would be one, so such an answer has no name.
    const response = request.response && isKept(request.response) ? request.response : null;
    const origin = `${epoch.id}#${request.seq}`;
    // Whether its answer is a line of its own can depend on which came first. That it was heard cannot.
    if (this.#several && epoch.machine !== machine) {
      const mine = this.#heardIn(machine, request);
      this.#answers.set(mine, (this.#answers.get(mine) ?? new Set()).add(JSON.stringify([origin, response])));
    }
    // In flight at the capture, or settled before it. Without an answer its nonce does not tell which: two copies can draw the same.
    if (epoch.machine !== machine && (request.outcome === "error" || response === null)) {
      this.#problem(request.run, "uncertain", `the point was saved during ${origin}, and ${machine} cannot tell whether that call reached the provider`);
      return { settled: "unresolved" };
    }

    const own = epoch.machine === machine, result = JSON.stringify([request.outcome, response]);
    let twice = false;
    if (this.#several) {
      const key = JSON.stringify([origin, request.nonce]), came = this.#results.get(key) ?? { origin, owner: epoch.machine, by: new Map<string, Set<string>>() };
      came.by.set(machine, (came.by.get(machine) ?? new Set()).add(result));
      this.#results.set(key, came);
    } else if (!own) {
      // Two lives of a copy can draw one nonce, and each made a request, also when the answer to one of them is known already.
      this.#db.prepare("INSERT OR IGNORE INTO answered VALUES (?, ?, ?, ?, ?)").run(request.run, machine, origin, request.nonce, response);
      // A file from before that table has only the lines.
      const { answers } = this.#db.prepare(`SELECT COUNT(*) AS answers FROM (SELECT response FROM answered WHERE run = ?1 AND machine = ?2 AND origin = ?3 AND nonce = ?4
        UNION SELECT o.response FROM operations o JOIN epochs e ON e.id = o.epoch WHERE o.origin = ?3 AND o.settle_nonce = ?4 AND e.machine = ?2)`).get(request.run, machine, origin, request.nonce) as { answers: number };
      twice = answers > 1;
      if (twice) this.#problem(request.run, "twice", twoAnswers(machine, origin));
    }
    // Settled before the capture and sent again, by its own machine or by a copy of it. One worker knows which of two results
    // came first, and says a conflict only when that was the machine's own. Over several workers nobody knows. There both
    // answers are counted in every order, and the two results are a conflict in every order: see #judge.
    const again = found.settle_nonce === request.nonce && (own || !this.#several || result === JSON.stringify([found.outcome, found.response]));
    if (again) {
      if (found.outcome === request.outcome && found.response === response) return { settled: "copy" };
      // Accepted from this copy before its owner settled with the same nonce.
      if (this.#accepted(request.run, machine, origin, response, request.nonce)) return { settled: "copy" };
      this.#problem(request.run, "conflict", twoResults(origin));
      if (epoch.machine === machine) this.#dispute(request, response);
      if (!twice) return { settled: "conflict" };
    }
    if (epoch.machine === machine) {
      if (found.settle_nonce !== null) {
        this.#problem(request.run, "conflict", `${machine} said twice what came of ${origin}`);
        this.#dispute(request, response);
        return { settled: "conflict" };
      }
      this.#db.prepare("UPDATE operations SET outcome = ?, response = ?, settle_nonce = ? WHERE epoch = ? AND seq = ?")
        .run(request.outcome, response, request.nonce, epoch.id, request.seq);
      this.#compare(request.run, epoch.id, request.seq, response);
      return { settled: "recorded" };
    }

    // The operation was in flight at the capture, and this machine is a copy that finished it by itself.
    // The same answer in another machine's hands is one request, whichever copy of the machine that sent it speaks first.
    const known = this.#db.prepare("SELECT 1 FROM operations WHERE origin = ?1 AND response = ?2 UNION ALL SELECT 1 FROM disputed WHERE origin = ?1 AND response = ?2").get(origin, response);
    if (known || found.response === response) return { settled: "copy" };
    const mine = this.#heardIn(machine, request);
    const seq = this.#between(request.run, mine);
    // No claim asked for this line, so it needs a nonce that no claim can have. Theirs are text, and SQLite never takes bytes for text.
    this.#db.prepare("INSERT INTO operations (epoch, seq, nonce, name, input, outcome, response, settle_nonce, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(mine, seq, Buffer.from(JSON.stringify([origin, response])), found.name, found.input, request.outcome, response, request.nonce, origin);
    return { settled: again ? "conflict" : "separate" };
  }

  /** The epoch that a machine is in when it settles. */
  #heardIn(machine: string, { run, current: id, last }: SettleRequest): string {
    const current = this.#epoch(run, id);
    if (current.machine !== machine) return this.#branch(run, machine, current.id, last).id;
    this.#adopt(run, machine, current.id);
    return current.id;
  }
  /** Whether this answer of a copy was accepted before: on a line of its own, or as the same request as another copy's, whose nonce is not kept. */
  #accepted(run: string, machine: string, origin: string, response: string | null, nonce: string): boolean {
    const line = this.#db.prepare("SELECT e.machine, o.settle_nonce AS nonce FROM operations o JOIN epochs e ON e.id = o.epoch WHERE o.origin = ? AND o.response = ?")
      .get(origin, response) as { machine: string; nonce: string } | undefined;
    if (!line || line.machine === machine) return line?.nonce === nonce;
    return this.#db.prepare("SELECT 1 FROM (SELECT * FROM differing UNION ALL SELECT run, machine, origin, response FROM held) WHERE run = ? AND machine = ? AND origin = ? AND response = ?")
      .get(run, machine, origin, response) !== undefined;
  }
  /** Whichever of its answers came first, the same lines of copies are left. */
  #dispute({ run, epoch, seq }: SettleRequest, response: string | null): void {
    if (response === null) return;
    this.#db.prepare("INSERT OR IGNORE INTO disputed VALUES (?, ?)").run(`${epoch}#${seq}`, response);
    this.#compare(run, epoch, seq, response);
  }
  /** A copy may settle first. Once the owner's response is known, a copy with the same one was never separate. */
  #compare(run: string, epoch: string, seq: number, response: string | null): void {
    if (response === null) return;
    this.#db.prepare("DELETE FROM operations WHERE origin = ? AND response = ? AND epoch IN (SELECT id FROM epochs WHERE run = ?)").run(`${epoch}#${seq}`, response, run);
  }

  /** Says that machines are about to be forked. Until they are declared the run is not vouched for: they may work unseen and be removed. */
  forking(run: string, { id, source, count }: Forking): void {
    this.#once(() => {
      const known = this.#forking(run, id);
      if (known) {
        if (known.source !== source || known.count !== count) throw new LedgerError(`the fork ${id} was announced before, with another source or count`);
        return;
      }
      const { had } = this.#db.prepare("SELECT COUNT(*) AS had FROM forkings WHERE run = ?").get(run) as { had: number };
      if (had >= mostForkings) throw new LedgerError(`run ${run} has announced all the forks it may`);
      this.#db.prepare("INSERT INTO forkings VALUES (?, ?, ?, ?)").run(run, id, source, count);
    });
  }
  #forking(run: string, id: string): Forking | undefined {
    return this.#db.prepare("SELECT id, source, count FROM forkings WHERE run = ? AND id = ?").get(run, id) as unknown as Forking | undefined;
  }
  /** Refuses a declaration that is not the one the announcement is waiting for, or that already fulfilled it. */
  #fulfils(run: string, id: string, machines: readonly Expected[]): void {
    const announced = this.#forking(run, id);
    if (!announced) throw new LedgerError(`run ${run} has no announced fork ${id}`);
    const { source, count } = announced;
    if (machines.length !== count || new Set(machines.map(({ machine }) => machine)).size !== count) throw new LedgerError(`the fork ${id} was announced with ${counted(count, "machine")}`);
    if (machines.some(({ from }) => from !== source)) throw new LedgerError(`the fork ${id} was announced as one of ${source}`);
    const fulfilled = this.#db.prepare("SELECT 1 FROM expected WHERE run = ? AND forking = ?").get(run, id) !== undefined;
    for (const { machine } of machines) {
      const known = this.#db.prepare("SELECT forking FROM expected WHERE run = ? AND machine = ?").get(run, machine) as { forking: string | null } | undefined;
      if (fulfilled && known?.forking !== id) throw new LedgerError(`the fork ${id} was declared before, with other machines`);
      if (!fulfilled && known) throw new LedgerError(`${machine} was declared before, so it is not of the fork ${id}`);
    }
  }

  /**
   * Says which machines the run has, and which was forked from which. Only the one that forks them knows. What was said
   * once stands. With `forking`, they are the machines of the fork that was announced with that id.
   */
  expect(run: string, machines: readonly Expected[], forking?: string): void {
    this.#once(() => {
      if (forking !== undefined) this.#fulfils(run, forking, machines);
      const rows = machines.map((expected) => (expected.from === null ? { machine: expected.machine, from: null, at: null, replaces: null } : { ...expected, replaces: expected.replaces ?? null }));
      // Before any is kept: a machine that is replaced was there before this declaration.
      for (const { machine, replaces } of rows) {
        if (replaces === machine) throw new LedgerError(`${machine} cannot replace itself`);
        if (replaces !== null && !this.#db.prepare("SELECT 1 FROM expected WHERE run = ? AND machine = ?").get(run, replaces)) throw new LedgerError(`${machine} cannot replace ${replaces}, which run ${run} has not declared`);
      }
      for (const { machine, from, at, replaces } of rows) {
        const known = this.#db.prepare("SELECT source, at, replaces FROM expected WHERE run = ? AND machine = ?").get(run, machine) as { source: string | null; at: number | null; replaces: string | null } | undefined;
        if (!known) this.#db.prepare("INSERT INTO expected VALUES (?, ?, ?, ?, ?, ?)").run(run, machine, from, at, forking ?? null, replaces);
        else if (known.source !== from || known.at !== at || known.replaces !== replaces) throw new LedgerError(`${machine} was declared before, with another source, time or replaced machine`);
      }
    });
  }
  /** The machines the run was said to have. */
  declared(run: string): string[] {
    return [...this.#expected(run).keys()];
  }
  #expected(run: string): Map<string, Expected> {
    const rows = this.#db.prepare("SELECT machine, source AS \"from\", at FROM expected WHERE run = ? ORDER BY machine").all(run) as unknown as Expected[];
    return new Map(rows.map((row) => [row.machine, row]));
  }
  /** Which machine each was forked from, as declared, or else as its epochs tell. */
  sources(run: string): Map<string, string> {
    const told = this.#db.prepare("SELECT e.machine, p.machine AS source FROM epochs e JOIN epochs p ON p.id = e.parent WHERE e.run = ?").all(run) as { machine: string; source: string }[];
    return new Map([...told.map(({ machine, source }) => [machine, source] as const), ...[...this.#expected(run).values()].flatMap(({ machine, from }) => (from === null ? [] : [[machine, from] as const]))]);
  }

  deliver(machine: string, otlp: string): void {
    const { size } = this.#db.prepare("SELECT COALESCE(SUM(OCTET_LENGTH(otlp)), 0) AS size FROM deliveries WHERE machine = ?").get(machine) as { size: number };
    if (size + Buffer.byteLength(otlp) > this.#limits.perMachine) throw new LedgerError(`${machine} has sent all the traces it may`);
    this.#db.prepare("INSERT INTO deliveries (at, machine, otlp) VALUES (?, ?, ?)").run(new Date().toISOString(), machine, otlp);
  }
  /** What these machines sent. One machine can always be read, for its store has a limit of its own. */
  deliveries(machines: readonly string[]): { n: number; at: string; machine: string; otlp: string }[] {
    const asked = JSON.stringify(machines);
    if (new Set(machines).size > 1) {
      const { size } = this.#db.prepare("SELECT COALESCE(SUM(OCTET_LENGTH(otlp)), 0) AS size FROM deliveries WHERE machine IN (SELECT value FROM json_each(?))").get(asked) as { size: number };
      if (size > this.#limits.perRead) throw new TooMuch(`these machines sent ${size} bytes of traces, and one read may have ${this.#limits.perRead}: name fewer machines`);
    }
    return this.#db.prepare("SELECT n, at, machine, otlp FROM deliveries WHERE machine IN (SELECT value FROM json_each(?)) ORDER BY n").all(asked) as never;
  }

  /** Calls that a machine closed without having settled, though they are settled in its name. Its own settlement never came, so another life sent that one. */
  #settledByAnother(run: string): { machine: string; origin: string }[] {
    const owed = this.#db.prepare(`SELECT DISTINCT machine, origin FROM owed WHERE run = ?1
      AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run = ?1 AND a.machine = owed.machine AND a.nonce = owed.nonce) ORDER BY origin, machine`).all(run) as { machine: string; origin: string }[];
    return owed.filter(({ machine, origin }) => {
      const at = origin.lastIndexOf("#"), epoch = origin.slice(0, at);
      return (this.#machineOf(run, epoch) === machine
        ? this.#db.prepare("SELECT 1 FROM operations WHERE epoch = ? AND seq = ? AND outcome IS NOT NULL").get(epoch, Number(origin.slice(at + 1)))
        : this.#db.prepare("SELECT 1 FROM held WHERE run = ? AND machine = ? AND origin = ? AND settled = 1").get(run, machine, origin)) !== undefined;
    });
  }
  report(run: string): Report {
    const epochs = this.#db.prepare(`SELECT id, machine, parent, at, closed, (SELECT COUNT(*) FROM operations WHERE epoch = epochs.id) AS operations
      FROM epochs WHERE run = ? ORDER BY rowid`).all(run) as unknown as Epoch[];
    const lacks = this.#db.prepare("SELECT seq FROM lacks WHERE epoch = ? ORDER BY seq");
    for (const epoch of epochs) epoch.lacks = (lacks.all(epoch.id) as { seq: number }[]).map(({ seq }) => seq);
    const closings = this.#closings(run, epochs);
    const closers = this.#db.prepare("SELECT nonce, own FROM closers WHERE epoch = ?");
    for (const epoch of epochs) {
      const its = epoch.closed ? closers.all(epoch.id) as { nonce: string; own: 0 | 1 }[] : [];
      if (its.length > 0 && its.every(({ nonce, own }) => nonce !== "" && this.#inherited(run, epoch.machine, { nonce, own: own === 1 }))) epoch.closed = 0;
      if (closings.closed.has(epoch.id)) epoch.closed = 1;
    }
    // One that only its source's close began holds nothing. The machine is done when it closed the epoch that it is in.
    const sent = this.#db.prepare("SELECT nonce FROM closes WHERE machine = ? AND run = ? AND epoch = ?"), done = new Set(epochs.flatMap(({ machine, closed }) => (closed ? [machine] : [])));
    for (const epoch of epochs) {
      if (epoch.closed || epoch.operations > 0 || epoch.parent !== null || !done.has(epoch.machine)) continue;
      const closes = sent.all(epoch.machine, run, epoch.id) as { nonce: string }[];
      if (closes.length > 0 && closes.every(({ nonce }) => this.#inherited(run, epoch.machine, { nonce, own: false }))) epoch.closed = 1;
    }
    const operations = this.#db.prepare(`SELECT o.epoch, o.seq, e.machine, o.name, o.outcome, o.response, o.origin AS "from"
      FROM operations o JOIN epochs e ON e.id = o.epoch WHERE e.run = ? ORDER BY o.epoch, o.seq`).all(run) as unknown as Operation[];
    const problems = this.#db.prepare("SELECT kind, detail FROM problems WHERE run = ? ORDER BY kind = 'more', kind, detail").all(run) as unknown as Problem[];
    const copied = new Set(operations.map(({ from }) => from));
    const answered = new Map<string, string>();
    for (const { epoch, seq, name, outcome, response } of operations) {
      const id = `${epoch}#${seq}`;
      if (outcome === "ok" && response !== null) {
        // A copy with its original's answer has no line of its own, so these are two operations and one request.
        const other = answered.get(response);
        if (other) problems.push({ kind: "repeated", detail: `${other} and ${id} have the same answer id, ${response}` });
        else answered.set(response, id);
      }
      if (outcome === null) problems.push({ kind: "unsettled", detail: `${id} (${name}) was registered, and nobody said what came of it` });
      else if (outcome === "error") problems.push({ kind: "uncertain", detail: `${id} (${name}) failed: the provider may still have done it` });
      else if (response === null && copied.has(id)) problems.push({ kind: "uncertain", detail: `${id} (${name}) has no answer id, so it may be the same request as the one that a copy reported` });
    }
    for (const { origin, machine } of this.#db.prepare("SELECT origin, machine FROM held WHERE run = ? AND settled = 0 ORDER BY origin, machine").all(run) as { origin: string; machine: string }[]) {
      problems.push({ kind: "uncertain", detail: `the point was saved during ${origin}, and ${machine} has not said what came of that call` });
    }
    for (const { machine, origin } of this.#settledByAnother(run)) problems.push({ kind: "twice", detail: `${machine} closed without having said what came of ${origin}, and that was said in its name, so there were two of this machine` });
    for (const one of closings.problems) problems.push(one);
    for (const { id, closed } of epochs) if (!closed) problems.push({ kind: "unclosed", detail: `${id} has not said it is done` });
    const unfulfilled = this.#db.prepare(`SELECT id, source, count FROM forkings
      WHERE run = ? AND id NOT IN (SELECT forking FROM expected WHERE run = ? AND forking IS NOT NULL) ORDER BY rowid`).all(run, run) as unknown as Forking[];
    for (const { id, source, count } of unfulfilled) {
      problems.push({ kind: "forking", detail: `the fork ${id} of ${source} into ${counted(count, "machine")} was announced and never declared, so what they did may be missing` });
    }
    const expected = this.#expected(run);
    if (expected.size === 0) problems.push({ kind: "undeclared", detail: "nobody said which machines to expect, so a silent one would go unnoticed" });
    else {
      for (const source of new Set([...expected.values()].flatMap(({ from }) => (from === null || expected.has(from) ? [] : [from])))) {
        problems.push({ kind: "undeclared", detail: `${source} was named as the source of others and never declared, so its silence would go unnoticed` });
      }
      const rows = this.#db.prepare("SELECT machine, parent, nonce, made FROM epochs WHERE run = ? ORDER BY id").all(run) as unknown as Held[];
      const heldBy = Map.groupBy(rows, ({ machine }) => machine);
      for (const machine of expected.keys()) if (!heldBy.has(machine)) problems.push({ kind: "silent", detail: `${machine} was expected and never heard of` });
      const machineOf = new Map(epochs.map(({ id, machine }) => [id, machine]));
      for (const [machine, held] of heldBy) {
        if (!expected.has(machine)) problems.push({ kind: "unexpected", detail: `${machine} was heard of and not expected` });
        else problems.push(...lineageProblems(machine, held, expected, heldBy, machineOf, this.#part?.apart ?? 0));
      }
    }
    const declared = this.#db.prepare("SELECT machine, source AS \"from\", replaces FROM expected WHERE run = ? ORDER BY rowid").all(run) as unknown as Declared[];
    const machines = declared.map(({ machine, from, replaces }) => ({ machine, from, replaces }));
    const settled = this.#db.prepare(`SELECT machine, origin, response FROM held WHERE run = ? AND response IS NOT NULL
      UNION ALL SELECT machine, origin, response FROM differing WHERE run = ? ORDER BY origin, machine, response`).all(run, run) as unknown as Carried[];
    const carried = settled.map(({ machine, origin, response }) => ({ machine, origin, response }));
    return { run, verdict: problems.length === 0 && epochs.length > 0 ? "VERIFIED" : "UNVERIFIED", count: operations.length, operations, epochs, problems, machines, carried };
  }

  /**
   * What only the whole of a replay can say. Lines of two workers may have come in another order than the one that was
   * chosen, so nothing may depend on which of them was there when another came.
   */
  #judge(run: string): void {
    for (const { id } of this.#db.prepare("SELECT id FROM epochs WHERE run = ? AND parent IS NULL AND nonce IS NULL ORDER BY id").all(run) as { id: string }[]) this.#problem(run, "gap", begunElsewhere(id));
    for (const { machine, parent, at } of this.#carried.values()) this.#within(run, machine, parent, at);
    for (const { origin, owner, by } of this.#results.values()) {
      for (const [machine, its] of by) if (machine !== owner && its.size > 1) this.#problem(run, "twice", twoAnswers(machine, origin));
      if (by.has(owner) && new Set([...by.values()].flatMap((its) => [...its])).size > 1) this.#problem(run, "conflict", twoResults(origin));
    }
    // Each worker kept to its limits by itself. Here all of it is counted, and too much is only said.
    const over = (what: string, most: number, sql: string): void => {
      for (const { of } of this.#db.prepare(sql).all(run, most) as { of: string }[]) this.#problem(run, "missed", `${of} has more ${what} than the ${most} it may have`);
    };
    over("epochs", this.#limits.epochs, "SELECT machine AS of FROM epochs WHERE run = ? GROUP BY machine HAVING COUNT(*) > ?");
    // A line that two forks could have counts for both.
    const most = this.#limits.operations, line = this.#db.prepare("SELECT epoch FROM operations WHERE origin = ? AND response = ?");
    for (const { of, had } of this.#db.prepare("SELECT id AS of, (SELECT COUNT(*) FROM operations WHERE epoch = epochs.id) AS had FROM epochs WHERE run = ? ORDER BY id").all(run) as { of: string; had: number }[]) {
      const others = [...this.#answers.get(of) ?? []].filter((key) => { const its = line.get(...JSON.parse(key) as [string, string]) as { epoch: string } | undefined; return its !== undefined && its.epoch !== of; }).length;
      if (had + others > most) this.#problem(run, "missed", `${of} has more calls than the ${most} it may have`);
    }
    over("closes", mostCloses, "SELECT machine AS of FROM closes WHERE run = ? GROUP BY machine HAVING COUNT(*) > ?");
  }
  /**
   * The report of a run that is put together from what several workers were told. `told` hands it over, entry by entry, each
   * through `tell`, and `given` has the numbers that the workers gave to its claims. Nothing of it stays in the file.
   * An entry that cannot be taken leaves nothing but a problem, so that none can keep the others from being reported.
   */
  replay(run: string, several: boolean, given: ReadonlyMap<string, ReadonlySet<number>>, told: (tell: (entry: At, at: number, take: () => void) => void) => void): Report {
    const misfits: Problem[] = [];
    const tell = (entry: At, at: number, take: () => void): void => {
      [this.entry, this.#at] = [entry, at];
      try {
        this.#once(take);
      } catch (error) {
        if (!isOfRequest(error)) throw error;
        // A worker took it, so something of the run is missing or was written by a client of another time.
        if (!(error instanceof Refused)) misfits.push({ kind: "gap", detail: `entry ${entry.n} of the journal ${entry.journal.slice(0, 8)} does not fit: ${error.message}` });
      }
    };
    this.#db.exec("BEGIN");
    this.#given = given;
    this.#several = several;
    for (const kept of [this.#touched, this.#carried, this.#results, this.#answers, this.#closed]) kept.clear();
    this.#early = [];
    try {
      told(tell);
      const early = this.#early;
      this.#early = undefined;
      for (const { machine, request, entry, at } of early) tell(entry, at, () => void this.#settle(machine, request));
      this.#judge(run);
      const report = this.report(run);
      return misfits.length === 0 ? report : { ...report, verdict: "UNVERIFIED", problems: [...misfits, ...report.problems] };
    } finally {
      this.#given = this.#early = this.#at = this.entry = undefined;
      this.#several = false;
      if (this.#db.isTransaction) this.#db.exec("ROLLBACK");
    }
  }

  close(): void {
    this.#db.close();
  }
}

interface Claimed { nonce: string; closes: number | null; seen: string | null; after: number | null }
interface Closing { id: number; closes: number; arrivals: readonly At[] }
/** The claims of one epoch, asked by each of its machine's closes which of them it cannot have known. */
class Claims {
  readonly count: number;
  /** How many closes each says that its client had begun, for those that say so. */
  readonly #closes: number[];
  readonly #others: { seen: Record<string, number> | undefined; after: number }[] = [];
  readonly #made = new Map<string, Claimed>();
  readonly #sorted = new Map<string, number[]>();
  constructor(claims: readonly Claimed[]) {
    this.count = claims.length;
    this.#closes = claims.flatMap(({ closes }) => closes ?? []).sort((one, other) => one - other);
    for (const claim of claims) {
      this.#made.set(claim.nonce, claim);
      if (claim.after !== null) this.#others.push({ seen: claim.seen === null ? undefined : JSON.parse(claim.seen) as Record<string, number>, after: claim.after });
    }
  }
  begunAfter(close: Closing, unanswered: readonly string[]): number {
    const { arrivals: [first, ...again] } = close;
    let all = atLeast(this.#closes, close.closes);
    // One that has seen the close's answer came after it.
    if (first && again.length === 0 && this.#others.every(({ seen }) => seen)) all += atLeast(this.#seenOf(first.journal), first.n);
    else all += this.#others.filter(({ seen, after }) => follows(seen, after, close)).length;
    for (const nonce of new Set(unanswered)) {
      const claim = this.#made.get(nonce);
      if (claim && !(claim.closes === null ? claim.after !== null && follows(claim.seen === null ? undefined : JSON.parse(claim.seen) as Record<string, number>, claim.after, close) : claim.closes >= close.closes)) all++;
    }
    return all;
  }
  #seenOf(journal: string): number[] {
    const sorted = this.#sorted.get(journal) ?? this.#others.map(({ seen }) => seen?.[journal] ?? 0).sort((one, other) => one - other);
    this.#sorted.set(journal, sorted);
    return sorted;
  }
}
function follows(seen: Record<string, number> | undefined, after: number, { id, arrivals }: Closing): boolean {
  return seen && arrivals.length > 0 ? arrivals.some(({ journal, n }) => (seen[journal] ?? 0) >= n) : after >= id;
}
/** How many of these, from the lowest to the highest, are no lower than `least`. */
function atLeast(sorted: readonly number[], least: number): number {
  let [from, to] = [0, sorted.length];
  while (from < to) {
    const middle = (from + to) >> 1;
    if (sorted[middle]! < least) from = middle + 1;
    else to = middle;
  }
  return sorted.length - from;
}

interface Held { machine: string; parent: string | null; nonce: string | null; made: number }
/**
 * Holds what a machine told the ledger against what is known of its birth. A process that dies takes its unreported work
 * with it, and one started in its place knows nothing of that, so a machine that began anew cannot be vouched for.
 */
function lineageProblems(machine: string, held: readonly Held[], expected: ReadonlyMap<string, Expected>, heldBy: ReadonlyMap<string, readonly Held[]>, machineOf: ReadonlyMap<string, string>, apart: number): Problem[] {
  const problems: Problem[] = [];
  const roots = held.filter(({ parent }) => parent === null);
  if (roots.length > 1) problems.push({ kind: "restarted", detail: `${machine} began ${roots.length} times: its process restarted, or it has more than one client` });
  // Up through the machines it was forked from: had one of them an epoch before the capture, this one was born with it.
  const ancestors = new Set<string>();
  let inherited = false;
  for (let at = expected.get(machine); at && at.from !== null && !ancestors.has(at.from); at = expected.get(at.from)) {
    const { from, at: ready } = at;
    ancestors.add(from);
    inherited ||= (heldBy.get(from) ?? []).some(({ made }) => made - ready < Math.max(apart, 1));
  }
  if (inherited) {
    // Unless the first claim itself was on its way at the capture: then both sent it, with one nonce.
    const others = new Set([...ancestors].flatMap((ancestor) => (heldBy.get(ancestor) ?? []).map(({ nonce }) => nonce)));
    if (roots.some(({ nonce }) => !others.has(nonce))) problems.push({ kind: "restarted", detail: `${machine} was started from the point of a process that the ledger knew, and began anew` });
  }
  for (const { parent } of held) {
    const source = parent === null ? undefined : machineOf.get(parent);
    if (source !== undefined && !ancestors.has(source)) problems.push({ kind: "unexpected", detail: `${machine} has the memory of ${source}, and was not declared as its copy` });
  }
  return problems;
}
