// The operation ledger. It lives outside every machine, so no Point can copy it.
//
// A machine claims an operation before it runs it. The claim names the epoch the machine believes it is in,
// and the worker says which machine is really asking. A fork carries its source's epoch in memory, so its first
// claim gives it away: the epoch is not its own. It is given a new one, whose parent is the epoch it came from.
// No hook, timer or coordinator has to notice the fork first.
import { DatabaseSync } from "node:sqlite";

export type Outcome = "ok" | "error";
export interface ClaimRequest { run: string; epoch: string | null; last: number; nonce: string; name: string; input: string; missed: number }
export interface PresentRequest { run: string; epoch: string; last: number; missed: number }
export type ClaimAnswer = { granted: { epoch: string; seq: number } } | { forked: { epoch: string; parent: string; at: number } };
export interface SettleRequest { run: string; epoch: string; seq: number; nonce: string; outcome: Outcome; response: string | null }
export type SettleAnswer = { settled: "recorded" | "copy" | "separate" | "unresolved" | "conflict" };

export interface Problem { kind: "unsettled" | "missed" | "uncertain" | "conflict" | "gap" | "silent" | "unexpected"; detail: string }
export interface Epoch { id: string; machine: string; parent: string | null; at: number | null; operations: number }
export interface Operation { epoch: string; seq: number; machine: string; name: string; outcome: Outcome | null; response: string | null; from: string | null }
export interface Report { run: string; verdict: "VERIFIED" | "UNVERIFIED"; count: number; operations: Operation[]; epochs: Epoch[]; problems: Problem[] }

export class LedgerError extends Error {}

export class Ledger {
  readonly #db: DatabaseSync;

  constructor(path: string) {
    this.#db = new DatabaseSync(path);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS epochs (
        id TEXT PRIMARY KEY, run TEXT NOT NULL, machine TEXT NOT NULL, parent TEXT REFERENCES epochs(id), at INTEGER,
        nonce TEXT, UNIQUE (run, machine, parent));
      CREATE TABLE IF NOT EXISTS operations (
        epoch TEXT NOT NULL REFERENCES epochs(id), seq INTEGER NOT NULL, nonce TEXT NOT NULL, name TEXT NOT NULL, input TEXT NOT NULL,
        outcome TEXT, response TEXT, settle_nonce TEXT, origin TEXT,
        PRIMARY KEY (epoch, seq), UNIQUE (epoch, nonce));
      CREATE TABLE IF NOT EXISTS problems (run TEXT NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL, UNIQUE (run, kind, detail));
      CREATE TABLE IF NOT EXISTS expected (run TEXT NOT NULL, machine TEXT NOT NULL, PRIMARY KEY (run, machine));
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
      this.#db.exec("ROLLBACK");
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
    this.#db.prepare("INSERT OR IGNORE INTO problems VALUES (?, ?, ?)").run(run, kind, detail);
  }
  /** The epoch of a machine that came from `parent`, made the first time it is asked for. */
  #branch(run: string, machine: string, parent: string, at: number): { id: string; at: number } {
    const known = this.#db.prepare("SELECT id, at FROM epochs WHERE run = ? AND machine = ? AND parent = ?").get(run, machine, parent) as { id: string; at: number } | undefined;
    if (known) return known;
    if (at >= this.#next(parent)) this.#problem(run, "gap", `${machine} carries operation ${at} of ${parent}, which was never claimed`);
    const id = `${parent}.${machine}`;
    this.#db.prepare("INSERT INTO epochs (id, run, machine, parent, at) VALUES (?, ?, ?, ?, ?)").run(id, run, machine, parent, at);
    return { id, at };
  }

  /** `machine` is what the worker says, never what the caller says. */
  claim(machine: string, request: ClaimRequest): ClaimAnswer {
    return this.#once(() => {
      let epoch: string;
      if (request.epoch === null) {
        // A process that has no epoch yet. A process restarted in the same machine begins another.
        epoch = `${request.run}/${machine}/${request.nonce.slice(0, 8)}`;
        this.#db.prepare("INSERT OR IGNORE INTO epochs (id, run, machine, nonce) VALUES (?, ?, ?, ?)").run(epoch, request.run, machine, request.nonce);
      } else {
        const claimed = this.#epoch(request.run, request.epoch);
        if (claimed.machine !== machine) {
          const branch = this.#branch(request.run, machine, claimed.id, request.last);
          return { forked: { epoch: branch.id, parent: claimed.id, at: branch.at } };
        }
        epoch = claimed.id;
      }
      // The same claim sent twice by a retrying client is one operation.
      const again = this.#db.prepare("SELECT seq FROM operations WHERE epoch = ? AND nonce = ?").get(epoch, request.nonce) as { seq: number } | undefined;
      if (again) return { granted: { epoch, seq: again.seq } };
      const seq = this.#next(epoch);
      if (request.missed > 0) this.#problem(request.run, "missed", `${request.missed} operation(s) of ${epoch} ran before #${seq} with the ledger out of reach`);
      this.#db.prepare("INSERT INTO operations (epoch, seq, nonce, name, input) VALUES (?, ?, ?, ?, ?)").run(epoch, seq, request.nonce, request.name, request.input);
      return { granted: { epoch, seq } };
    });
  }

  /** A machine says it is there and done, so that one with no operations of its own is known from one that was lost. */
  present(machine: string, request: PresentRequest): { epoch: string } {
    return this.#once(() => {
      const claimed = this.#epoch(request.run, request.epoch);
      const epoch = claimed.machine === machine ? claimed.id : this.#branch(request.run, machine, claimed.id, request.last).id;
      if (request.missed > 0) this.#problem(request.run, "missed", `${request.missed} operation(s) of ${epoch} ran with the ledger out of reach`);
      return { epoch };
    });
  }

  settle(machine: string, request: SettleRequest): SettleAnswer {
    return this.#once(() => {
      const epoch = this.#epoch(request.run, request.epoch);
      const found = this.#db.prepare("SELECT * FROM operations WHERE epoch = ? AND seq = ?").get(epoch.id, request.seq) as
        { name: string; input: string; outcome: Outcome | null; response: string | null; settle_nonce: string | null } | undefined;
      if (!found) throw new LedgerError(`operation ${request.epoch}#${request.seq} was never claimed`);
      const same = found.outcome === request.outcome && found.response === request.response;

      // Settled before the capture and sent again, by its own machine or by a copy of it.
      if (found.settle_nonce === request.nonce) {
        if (same) return { settled: "copy" as const };
        this.#problem(request.run, "conflict", `${epoch.id}#${request.seq} was settled twice with one nonce and two results`);
        return { settled: "conflict" as const };
      }
      if (epoch.machine === machine) {
        if (found.settle_nonce !== null) {
          this.#problem(request.run, "conflict", `${machine} settled ${epoch.id}#${request.seq} twice`);
          return { settled: "conflict" as const };
        }
        this.#db.prepare("UPDATE operations SET outcome = ?, response = ?, settle_nonce = ? WHERE epoch = ? AND seq = ?")
          .run(request.outcome, request.response, request.nonce, epoch.id, request.seq);
        this.#compare(request.run, epoch.id, request.seq, request.response);
        return { settled: "recorded" as const };
      }

      // The operation was in flight at the capture, and this machine is a copy that finished it by itself.
      const branch = this.#branch(request.run, machine, epoch.id, request.seq);
      const origin = `${epoch.id}#${request.seq}`;
      if (request.outcome === "error" || request.response === null) {
        this.#problem(request.run, "uncertain", `${origin} was in flight at a capture, and ${machine} cannot tell whether its copy reached the provider`);
        return { settled: "unresolved" as const };
      }
      const known = this.#db.prepare("SELECT seq FROM operations WHERE epoch = ? AND nonce = ?").get(branch.id, request.nonce);
      if (!known && !(found.response === request.response)) {
        this.#db.prepare("INSERT INTO operations (epoch, seq, nonce, name, input, outcome, response, settle_nonce, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(branch.id, this.#next(branch.id), request.nonce, found.name, found.input, request.outcome, request.response, request.nonce, origin);
      }
      return { settled: found.response === request.response ? ("copy" as const) : ("separate" as const) };
    });
  }

  /** A copy may settle first. Once the owner's response is known, a copy with the same one was never separate. */
  #compare(run: string, epoch: string, seq: number, response: string | null): void {
    if (response === null) return;
    this.#db.prepare("DELETE FROM operations WHERE origin = ? AND response = ? AND epoch IN (SELECT id FROM epochs WHERE run = ?)").run(`${epoch}#${seq}`, response, run);
  }

  /** Every machine that should have been heard of. One that never claims anything shows as silent. */
  expect(run: string, machines: readonly string[]): void {
    this.#once(() => machines.forEach((machine) => this.#db.prepare("INSERT OR IGNORE INTO expected VALUES (?, ?)").run(run, machine)));
  }

  deliver(machine: string, otlp: string): void {
    this.#db.prepare("INSERT INTO deliveries (at, machine, otlp) VALUES (?, ?, ?)").run(new Date().toISOString(), machine, otlp);
  }
  deliveries(): { n: number; at: string; machine: string; otlp: string }[] {
    return this.#db.prepare("SELECT n, at, machine, otlp FROM deliveries ORDER BY n").all() as never;
  }

  report(run: string): Report {
    const epochs = this.#db.prepare(`SELECT id, machine, parent, at, (SELECT COUNT(*) FROM operations WHERE epoch = epochs.id) AS operations
      FROM epochs WHERE run = ? ORDER BY id`).all(run) as unknown as Epoch[];
    const operations = this.#db.prepare(`SELECT o.epoch, o.seq, e.machine, o.name, o.outcome, o.response, o.origin AS "from"
      FROM operations o JOIN epochs e ON e.id = o.epoch WHERE e.run = ? ORDER BY o.epoch, o.seq`).all(run) as unknown as Operation[];
    const problems = this.#db.prepare("SELECT kind, detail FROM problems WHERE run = ? ORDER BY kind, detail").all(run) as unknown as Problem[];
    for (const operation of operations) {
      if (operation.outcome === null) problems.push({ kind: "unsettled", detail: `${operation.epoch}#${operation.seq} (${operation.name}) was claimed and never settled` });
      else if (operation.outcome === "error") problems.push({ kind: "uncertain", detail: `${operation.epoch}#${operation.seq} (${operation.name}) failed: the provider may still have done it` });
    }
    const expected = (this.#db.prepare("SELECT machine FROM expected WHERE run = ? ORDER BY machine").all(run) as { machine: string }[]).map(({ machine }) => machine);
    if (expected.length > 0) {
      const heard = new Set(epochs.map(({ machine }) => machine));
      for (const machine of expected) if (!heard.has(machine)) problems.push({ kind: "silent", detail: `${machine} was expected and never heard of` });
      for (const machine of heard) if (!expected.includes(machine)) problems.push({ kind: "unexpected", detail: `${machine} was heard of and not expected` });
    }
    return { run, verdict: problems.length === 0 && epochs.length > 0 ? "VERIFIED" : "UNVERIFIED", count: operations.length, operations, epochs, problems };
  }

  close(): void {
    this.#db.close();
  }
}
