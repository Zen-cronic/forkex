// The operation ledger. It lives outside every machine, so no Point can copy it.
//
// A machine claims an operation before it runs it. The claim names the epoch the machine believes it is in,
// and the worker says which machine is really asking. A fork carries its source's epoch in memory, so its first
// claim gives it away: the epoch is not its own. It is given a new one, whose parent is the epoch it came from.
// No hook, timer or coordinator has to notice the fork first.
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Outcome = "ok" | "error";
export interface ClaimRequest { run: string; epoch: string | null; last: number; nonce: string; name: string; input: string; missed: number; open: readonly string[] }
export interface PresentRequest {
  run: string; epoch: string | null; last: number; nonce: string; missed: number; open: readonly string[];
  /** Where this memory was when it learned that it is in a copy. Null when it never did. */
  came: { epoch: string; last: number } | null;
}
export type ClaimAnswer = { granted: { epoch: string; seq: number } } | { forked: { epoch: string; parent: string; at: number } };
/** `epoch` and `seq` name the operation. `current` and `last` are where the client believes it is now. */
export interface SettleRequest { run: string; epoch: string; seq: number; current: string; last: number; nonce: string; outcome: Outcome; response: string | null }
export type SettleAnswer = { settled: "recorded" | "copy" | "separate" | "unresolved" | "conflict" };

export interface Problem { kind: "unsettled" | "missed" | "uncertain" | "conflict" | "gap" | "silent" | "unexpected" | "undeclared" | "forking" | "unclosed" | "restarted" | "repeated" | "more"; detail: string }
export interface Epoch { id: string; machine: string; parent: string | null; at: number | null; closed: 0 | 1; operations: number; /** The parent's operations this memory was still waiting to be granted at the capture. */ lacks: number[] }
export interface Operation { epoch: string; seq: number; machine: string; name: string; outcome: Outcome | null; response: string | null; from: string | null }
export interface Report { run: string; verdict: "VERIFIED" | "UNVERIFIED"; count: number; operations: Operation[]; epochs: Epoch[]; problems: Problem[]; /** Those declared, in that order. */ machines: Declared[]; /** Absent only from a report that was recorded before the ledger kept it. */ carried?: Carried[] }
/** The answer a machine got to an operation that another one claimed. One that gave two different answers is listed with both. */
export interface Carried { machine: string; origin: string; response: string }

/**
 * A machine the run should have. `from` is the machine its Point was taken of, and `at` when that Point was ready, by the
 * worker's clock. `replaces` is the machine it was rolled back from. That is only listed: no count or verdict depends on it.
 */
export type Expected = { machine: string; from: null } | { machine: string; from: string; at: number; replaces?: string };
export interface Declared { machine: string; from: string | null; replaces: string | null }
/** Said before the machines of a fork are made. `count` is how many there will be, and `id` what their declaration names. */
export interface Forking { id: string; source: string; count: number }

export class LedgerError extends Error {}
/** More was asked for than one read may load. */
export class TooMuch extends LedgerError {}
/** A machine asked for more than it may have. What it said is kept all the same. */
class Refused extends LedgerError {}
/** The layout of the tables below. A change to them is a new number, and a new file. */
export const schema = 7;
const mostCloses = 10_000;
/** That one run may announce. */
const mostForkings = 10_000;
const shortId = (...parts: string[]): string => createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
const mostTraces = 64 * 1024 * 1024;
/** Traces are in bytes. No machine may fill the worker's disk, and no read may fill its memory. */
export interface Limits { perMachine?: number; perRead?: number; /** That one machine may have, in all runs. */ epochs?: number; /** That one epoch may hold. */ operations?: number; /** That one run keeps. */ problems?: number }

export class Ledger {
  readonly #db: DatabaseSync;
  readonly now: () => number;
  readonly #limits: Required<Limits>;

  constructor(path: string, now: () => number = Date.now, { perMachine = mostTraces, perRead = mostTraces, epochs = 1_000, operations = 100_000, problems = 1_000 }: Limits = {}) {
    this.now = now;
    this.#limits = { perMachine, perRead, epochs, operations, problems };
    this.#db = new DatabaseSync(path);
    const { tables } = this.#db.prepare("SELECT COUNT(*) AS tables FROM sqlite_master").get() as { tables: number };
    const { user_version: found } = this.#db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (tables > 0 && found !== schema) throw new LedgerError(`${path} holds a ledger of layout ${found}, and this one is ${schema}: give it a file of its own`);
    this.#db.exec(`PRAGMA user_version = ${schema}`);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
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
    `);
  }

  #once<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const answer = work();
      this.#db.exec("COMMIT");
      return answer;
    } catch (error) {
      this.#db.exec(error instanceof Refused ? "COMMIT" : "ROLLBACK");
      throw error;
    }
  }
  #epoch(run: string, id: string): { id: string; machine: string } {
    const epoch = this.#db.prepare("SELECT id, machine FROM epochs WHERE run = ? AND id = ?").get(run, id) as { id: string; machine: string } | undefined;
    if (!epoch) throw new LedgerError(`run ${run} has no epoch ${id}`);
    return epoch;
  }
  #next(epoch: string): number {
    return (this.#db.prepare("SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM operations WHERE epoch = ?").get(epoch) as { next: number }).next;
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
  /** The number of an epoch's next operation, if it may have one more. */
  #room(run: string, epoch: string): number {
    const seq = this.#next(epoch);
    if (seq > this.#limits.operations) this.#refuse(run, `${epoch} has all the operations it may have`);
    return seq;
  }
  #makeEpoch(run: string, machine: string, epoch: { id: string; parent?: string; at?: number; nonce?: string }): void {
    const { had } = this.#db.prepare("SELECT COUNT(*) AS had FROM epochs WHERE machine = ?").get(machine) as { had: number };
    if (had >= this.#limits.epochs) {
      const what = `${machine} has all the epochs it may have`;
      // A note in every run it cares to name would have no limit, and a run nobody has been heard in is not vouched for anyway.
      if (!this.#db.prepare("SELECT 1 FROM epochs WHERE run = ? UNION ALL SELECT 1 FROM expected WHERE run = ?").get(run, run)) throw new LedgerError(what);
      this.#refuse(run, what);
    }
    this.#db.prepare("INSERT INTO epochs (id, run, machine, parent, at, nonce, made) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(epoch.id, run, machine, epoch.parent ?? null, epoch.at ?? null, epoch.nonce ?? null, this.now());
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
  /** The epoch of a machine that came from `parent`, made the first time it is asked for. */
  #branch(run: string, machine: string, parent: string, at: number): { id: string; at: number } {
    const known = this.#db.prepare("SELECT id, at FROM epochs WHERE run = ? AND machine = ? AND parent = ?").get(run, machine, parent) as { id: string; at: number } | undefined;
    if (known) {
      this.#reached(run, machine, { epoch: parent, last: at });
      return known;
    }
    if (at >= this.#next(parent)) this.#problem(run, "gap", `${machine} carries operation ${at} of ${parent}, which was never claimed`);
    const id = `${run}/${shortId(parent, machine)}`;
    this.#makeEpoch(run, machine, { id, parent, at });
    // It may have said what it carries before it had this epoch.
    for (const { origin } of this.#db.prepare("SELECT origin FROM held WHERE run = ? AND machine = ?").all(run, machine) as { origin: string }[]) this.#carries(run, machine, origin);
    return { id, at };
  }

  /** A process with no epoch yet begins one. One restarted in the same machine begins another. */
  #begin(run: string, machine: string, nonce: string): string {
    const id = `${run}/${shortId(machine, nonce)}`;
    if (!this.#db.prepare("SELECT 1 FROM epochs WHERE id = ?").get(id)) this.#makeEpoch(run, machine, { id, nonce });
    return id;
  }
  /** Notes what a fork carries unsettled. Its own operations need no note: the ledger has them unsettled already. */
  #hold(run: string, machine: string, open: readonly string[]): void {
    for (const origin of open) {
      const owner = this.#db.prepare("SELECT machine FROM epochs WHERE run = ? AND id = ?").get(run, origin.slice(0, origin.lastIndexOf("#"))) as { machine: string } | undefined;
      if (!owner) this.#problem(run, "gap", `${machine} carries ${origin}, which was never claimed`);
      else if (owner.machine !== machine) {
        const { changes } = this.#db.prepare("INSERT OR IGNORE INTO held (run, machine, origin, settled) VALUES (?, ?, ?, 0)").run(run, machine, origin);
        if (changes > 0) this.#carries(run, machine, origin);
      }
    }
  }

  /** `machine` is what the worker says, never what the caller says. */
  claim(machine: string, request: ClaimRequest): ClaimAnswer {
    return this.#once(() => {
      this.#hold(request.run, machine, request.open);
      let epoch: string;
      if (request.epoch === null) epoch = this.#begin(request.run, machine, request.nonce);
      else {
        const claimed = this.#epoch(request.run, request.epoch);
        if (claimed.machine !== machine) {
          const branch = this.#branch(request.run, machine, claimed.id, request.last);
          this.#db.prepare("INSERT OR IGNORE INTO lacks SELECT ?, seq FROM operations WHERE epoch = ? AND nonce = ?").run(branch.id, claimed.id, request.nonce);
          return { forked: { epoch: branch.id, parent: claimed.id, at: branch.at } };
        }
        epoch = claimed.id;
      }
      if (request.missed > 0) this.#problem(request.run, "missed", `${request.missed} operation(s) of ${epoch} ran with the ledger out of reach`);
      // The same claim sent twice by a retrying client is one operation.
      const again = this.#db.prepare("SELECT seq FROM operations WHERE epoch = ? AND nonce = ?").get(epoch, request.nonce) as { seq: number } | undefined;
      if (again) return { granted: { epoch, seq: again.seq } };
      const seq = this.#room(request.run, epoch);
      this.#db.prepare("INSERT INTO operations (epoch, seq, nonce, name, input) VALUES (?, ?, ?, ?, ?)").run(epoch, seq, request.nonce, request.name, request.input);
      this.#db.prepare("UPDATE epochs SET closed = 0 WHERE id = ?").run(epoch);
      return { granted: { epoch, seq } };
    });
  }

  /** A machine says it is done, and hands over what it could not settle. Silence never counts as done. */
  present(machine: string, request: PresentRequest): { epoch: string } {
    return this.#once(() => {
      this.#hold(request.run, machine, request.open);
      if (request.came) this.#reached(request.run, machine, request.came);
      const again = this.#db.prepare("SELECT epoch FROM closes WHERE machine = ? AND run = ? AND nonce = ?").get(machine, request.run, request.nonce) as { epoch: string } | undefined;
      let epoch: string;
      if (again) epoch = again.epoch;
      else if (request.epoch === null) epoch = this.#begin(request.run, machine, request.nonce);
      else {
        const claimed = this.#epoch(request.run, request.epoch);
        epoch = claimed.machine === machine ? claimed.id : this.#branch(request.run, machine, claimed.id, request.last).id;
      }
      if (request.missed > 0) this.#problem(request.run, "missed", `${request.missed} operation(s) of ${epoch} ran with the ledger out of reach`);
      // A close that arrives again closes nothing: the machine may have worked since, under any of its epochs.
      if (again) return { epoch };
      const { had } = this.#db.prepare("SELECT COUNT(*) AS had FROM closes WHERE machine = ?").get(machine) as { had: number };
      if (had >= mostCloses) throw new Refused(`${machine} has sent all the closes it may`);
      this.#db.prepare("INSERT INTO closes VALUES (?, ?, ?, ?)").run(machine, request.run, request.nonce, epoch);
      // Nor does one that arrives late, after a claim that was made after it.
      const { claimed } = this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS claimed FROM operations WHERE epoch = ? AND origin IS NULL").get(epoch) as { claimed: number };
      if (claimed > (epoch === request.epoch ? request.last : 0)) return { epoch };
      // One process can hold several epochs: a fork of a fork may have finished work under its grandparent's and its
      // parent's. They share a root, and it is done with all of them. Another process in the machine has another root.
      this.#db.prepare(`WITH RECURSIVE
        up (id, parent) AS (SELECT id, parent FROM epochs WHERE id = ? UNION SELECT e.id, e.parent FROM epochs e JOIN up ON e.id = up.parent),
        tree (id) AS (SELECT id FROM up WHERE parent IS NULL UNION SELECT e.id FROM epochs e JOIN tree ON e.parent = tree.id)
        UPDATE epochs SET closed = 1 WHERE machine = ? AND id IN (SELECT id FROM tree)`).run(epoch, machine);
      return { epoch };
    });
  }

  settle(machine: string, request: SettleRequest): SettleAnswer {
    return this.#once(() => {
      const answer = this.#settle(machine, request);
      // Last, because a refusal keeps what was written before it: refused, the machine has not said what came of its copy.
      if (this.#epoch(request.run, request.epoch).machine !== machine) {
        const origin = `${request.epoch}#${request.seq}`, response = request.response || null;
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
    if (!found) throw new LedgerError(`operation ${request.epoch}#${request.seq} was never claimed`);
    const response = request.response || null;
    const origin = `${epoch.id}#${request.seq}`;
    // In flight at the capture, or settled before it. Without an answer its nonce does not tell which: two copies can draw the same.
    if (epoch.machine !== machine && (request.outcome === "error" || response === null)) {
      this.#problem(request.run, "uncertain", `${origin} was in flight at a capture, and ${machine} cannot tell whether its copy reached the provider`);
      return { settled: "unresolved" };
    }

    // Settled before the capture and sent again, by its own machine or by a copy of it.
    if (found.settle_nonce === request.nonce) {
      if (found.outcome === request.outcome && found.response === response) return { settled: "copy" };
      // Accepted from this copy before its owner settled with the same nonce.
      if (this.#accepted(request.run, machine, origin, response, request.nonce)) return { settled: "copy" };
      this.#problem(request.run, "conflict", `${origin} was settled twice with one nonce and two results`);
      return { settled: "conflict" };
    }
    if (epoch.machine === machine) {
      if (found.settle_nonce !== null) {
        this.#problem(request.run, "conflict", `${machine} settled ${origin} twice`);
        return { settled: "conflict" };
      }
      this.#db.prepare("UPDATE operations SET outcome = ?, response = ?, settle_nonce = ? WHERE epoch = ? AND seq = ?")
        .run(request.outcome, response, request.nonce, epoch.id, request.seq);
      this.#compare(request.run, epoch.id, request.seq, response);
      return { settled: "recorded" };
    }

    // The operation was in flight at the capture, and this machine is a copy that finished it by itself.
    // The same answer in another machine's hands is one request, whichever copy of the machine that sent it speaks first.
    const known = this.#db.prepare("SELECT 1 FROM operations WHERE origin = ? AND response = ?").get(origin, response);
    if (known || found.response === response) return { settled: "copy" };
    const current = this.#epoch(request.run, request.current);
    const mine = current.machine === machine ? current.id : this.#branch(request.run, machine, current.id, request.last).id;
    this.#db.prepare("INSERT INTO operations (epoch, seq, nonce, name, input, outcome, response, settle_nonce, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(mine, this.#room(request.run, mine), request.nonce, found.name, found.input, request.outcome, response, request.nonce, origin);
    return { settled: "separate" };
  }

  /** Whether this answer of a copy was accepted before: on a line of its own, or as the same request as another copy's, whose nonce is not kept. */
  #accepted(run: string, machine: string, origin: string, response: string | null, nonce: string): boolean {
    const line = this.#db.prepare("SELECT e.machine, o.settle_nonce AS nonce FROM operations o JOIN epochs e ON e.id = o.epoch WHERE o.origin = ? AND o.response = ?")
      .get(origin, response) as { machine: string; nonce: string } | undefined;
    if (!line || line.machine === machine) return line?.nonce === nonce;
    return this.#db.prepare("SELECT 1 FROM (SELECT * FROM differing UNION ALL SELECT run, machine, origin, response FROM held) WHERE run = ? AND machine = ? AND origin = ? AND response = ?")
      .get(run, machine, origin, response) !== undefined;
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
    if (machines.length !== count || new Set(machines.map(({ machine }) => machine)).size !== count) throw new LedgerError(`the fork ${id} was announced with ${count} machine(s)`);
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

  report(run: string): Report {
    const epochs = this.#db.prepare(`SELECT id, machine, parent, at, closed, (SELECT COUNT(*) FROM operations WHERE epoch = epochs.id) AS operations
      FROM epochs WHERE run = ? ORDER BY rowid`).all(run) as unknown as Epoch[];
    const lacks = this.#db.prepare("SELECT seq FROM lacks WHERE epoch = ? ORDER BY seq");
    for (const epoch of epochs) epoch.lacks = (lacks.all(epoch.id) as { seq: number }[]).map(({ seq }) => seq);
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
      if (outcome === null) problems.push({ kind: "unsettled", detail: `${id} (${name}) was claimed and never settled` });
      else if (outcome === "error") problems.push({ kind: "uncertain", detail: `${id} (${name}) failed: the provider may still have done it` });
      else if (response === null && copied.has(id)) problems.push({ kind: "uncertain", detail: `${id} (${name}) has no answer id, so it may be the same request as its copy's` });
    }
    for (const { origin, machine } of this.#db.prepare("SELECT origin, machine FROM held WHERE run = ? AND settled = 0 ORDER BY origin, machine").all(run) as { origin: string; machine: string }[]) {
      problems.push({ kind: "uncertain", detail: `${origin} was unsettled in the memory of ${machine}, which has not said what came of its copy` });
    }
    for (const { id, closed } of epochs) if (!closed) problems.push({ kind: "unclosed", detail: `${id} has not said it is done` });
    const unfulfilled = this.#db.prepare(`SELECT id, source, count FROM forkings
      WHERE run = ? AND id NOT IN (SELECT forking FROM expected WHERE run = ? AND forking IS NOT NULL) ORDER BY rowid`).all(run, run) as unknown as Forking[];
    for (const { id, source, count } of unfulfilled) {
      problems.push({ kind: "forking", detail: `the fork ${id} of ${source} into ${count} machine(s) was announced and never declared, so what they did may be missing` });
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
        else problems.push(...lineageProblems(machine, held, expected, heldBy, machineOf));
      }
    }
    const declared = this.#db.prepare("SELECT machine, source AS \"from\", replaces FROM expected WHERE run = ? ORDER BY rowid").all(run) as unknown as Declared[];
    const machines = declared.map(({ machine, from, replaces }) => ({ machine, from, replaces }));
    const settled = this.#db.prepare(`SELECT machine, origin, response FROM held WHERE run = ? AND response IS NOT NULL
      UNION ALL SELECT machine, origin, response FROM differing WHERE run = ? ORDER BY origin, machine, response`).all(run, run) as unknown as Carried[];
    const carried = settled.map(({ machine, origin, response }) => ({ machine, origin, response }));
    return { run, verdict: problems.length === 0 && epochs.length > 0 ? "VERIFIED" : "UNVERIFIED", count: operations.length, operations, epochs, problems, machines, carried };
  }

  close(): void {
    this.#db.close();
  }
}

interface Held { machine: string; parent: string | null; nonce: string | null; made: number }
/**
 * Holds what a machine told the ledger against what is known of its birth. A process that dies takes its unreported work
 * with it, and one started in its place knows nothing of that, so a machine that began anew cannot be vouched for.
 */
function lineageProblems(machine: string, held: readonly Held[], expected: ReadonlyMap<string, Expected>, heldBy: ReadonlyMap<string, readonly Held[]>, machineOf: ReadonlyMap<string, string>): Problem[] {
  const problems: Problem[] = [];
  const roots = held.filter(({ parent }) => parent === null);
  if (roots.length > 1) problems.push({ kind: "restarted", detail: `${machine} began ${roots.length} times: its process restarted, or it has more than one client` });
  // Up through the machines it was forked from: had one of them an epoch before the capture, this one was born with it.
  const ancestors = new Set<string>();
  let inherited = false;
  for (let at = expected.get(machine); at && at.from !== null && !ancestors.has(at.from); at = expected.get(at.from)) {
    const { from, at: ready } = at;
    ancestors.add(from);
    inherited ||= (heldBy.get(from) ?? []).some(({ made }) => made <= ready);
  }
  if (inherited) {
    // Unless the first claim itself was on its way at the capture: then both sent it, with one nonce.
    const others = new Set([...ancestors].flatMap((ancestor) => (heldBy.get(ancestor) ?? []).map(({ nonce }) => nonce)));
    if (roots.some(({ nonce }) => !others.has(nonce))) problems.push({ kind: "restarted", detail: `${machine} was forked from a process the ledger knew, and began anew` });
  }
  for (const { parent } of held) {
    const source = parent === null ? undefined : machineOf.get(parent);
    if (source !== undefined && !ancestors.has(source)) problems.push({ kind: "unexpected", detail: `${machine} carries the memory of ${source}, and was not declared as its fork` });
  }
  return problems;
}
