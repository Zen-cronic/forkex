// One worker's part of the evidence. It answers the machines on its worker by itself, and keeps what each of them told,
// in the order it answered, for the collector.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Database, Ledger, LedgerError, once, Refused, TooMuch, type Expected, type Forking, type Limits, type Problem, type Report } from "./ledger.ts";
import { mostSeen, mostTold, tell, tracesPath, type Told } from "./told.ts";

/** One thing that a machine told a worker, and its place in what that worker was told. */
export interface Entry {
  /** From 1, with no gaps. */
  n: number;
  /** By the worker's clock, in ms. */
  at: number;
  machine: string; path: Told; body: string;
  /** For a claim that was granted, the number it was given. Null for a request that was refused and kept. */
  granted?: number | null;
}

/** There is no room for a request. It may repeat one that was counted, so this does not say that it was not. */
export class Full extends LedgerError {}

export class Station {
  /** Names this worker's journal. It is as old as the file. */
  readonly journal: string;
  /** The worker's name, for people. */
  worker: string;
  readonly #db: DatabaseSync;
  readonly #ledger: Ledger;
  readonly #clock: () => number;
  readonly #most: number;
  readonly #fits: number | undefined;
  #latest: number;

  /** `most` is what a request to the collector may have, in bytes, if there is one. An entry that is larger could never be handed over. */
  constructor(file: string, { worker, now = Date.now, limits = {}, most }: { worker: string; now?: () => number; limits?: Limits; most?: number }) {
    this.#fits = most;
    this.worker = worker;
    this.#clock = now;
    this.#most = limits.requests ?? 2 ** 30;
    this.#db = new Database(file);
    this.#ledger = new Ledger(this.#db, () => this.now(), limits, {});
    if (this.#db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'journals'").get()) throw new LedgerError(`${file} is a collector's: give the service a file of its own`);
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS journal (id TEXT NOT NULL);
      -- The traces are among the deliveries.
      CREATE TABLE IF NOT EXISTS told (n INTEGER PRIMARY KEY, at INTEGER NOT NULL, machine TEXT NOT NULL, path TEXT NOT NULL, body TEXT, delivery INTEGER, granted INTEGER);
      CREATE TABLE IF NOT EXISTS stored (machine TEXT PRIMARY KEY, bytes INTEGER NOT NULL) WITHOUT ROWID;
      -- Other journals that the machines of a run have seen.
      CREATE TABLE IF NOT EXISTS elsewhere (run TEXT NOT NULL, journal TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (run, journal)) WITHOUT ROWID;
    `);
    const made = this.#db.prepare("SELECT id FROM journal").get() as { id: string } | undefined;
    this.journal = made?.id ?? randomUUID();
    if (!made) this.#db.prepare("INSERT INTO journal VALUES (?)").run(this.journal);
    this.#latest = (this.#db.prepare("SELECT COALESCE(MAX(at), 0) AS at FROM (SELECT at FROM told ORDER BY n DESC LIMIT 1)").get() as { at: number }).at;
  }

  /** The worker's clock. It never goes back, so that what is answered later has no earlier time. */
  now(): number {
    return (this.#latest = Math.max(this.#latest, this.#clock()));
  }

  /** What a machine is answered, or undefined for a path that is not for machines. All of it is on the disk by then. */
  tell(machine: string, path: string, body: string, only?: string): object | undefined {
    const bytes = Buffer.byteLength(body);
    if (bytes > mostTold) throw new LedgerError(`the request is larger than ${mostTold / 2 ** 20} MiB`);
    // Written as JSON once more, it can become twice as long. The rest of the request to the collector is far below 16 KiB.
    if (this.#fits !== undefined && bytes * 2 > this.#fits - 2 ** 14 && Buffer.byteLength(JSON.stringify(body)) > this.#fits - 2 ** 14) throw new TooMuch("the request is too large to be handed over to the collector");
    return once(this.#db, () => {
      const at = this.now();
      let answer: object | undefined, refused: Refused | undefined;
      try {
        answer = tell(this.#ledger, machine, path, body, only);
      } catch (error) {
        if (!(error instanceof Refused)) throw error;
        refused = error;
      }
      if (!answer && !refused) return undefined;
      const { n } = this.#db.prepare("SELECT COALESCE(MAX(n), 0) + 1 AS n FROM told").get() as { n: number };
      const keep = this.#db.prepare("INSERT INTO told (n, at, machine, path, body, delivery, granted) VALUES (?, ?, ?, ?, ?, ?, ?)");
      if (path === tracesPath) {
        keep.run(n, at, machine, path, null, this.#lastDelivery(), null);
        return answer;
      }
      this.#store(machine, Buffer.byteLength(body));
      const { granted } = (answer ?? {}) as { granted?: { seq: number } };
      // 0 is no number that is given: it marks what was refused.
      keep.run(n, at, machine, path, body, null, refused ? 0 : granted?.seq ?? null);
      this.#look(JSON.parse(body) as { run: string; seen?: Record<string, number> });
      if (refused) throw refused;
      return { ...answer, at: { journal: this.journal, n } };
    });
  }
  #lastDelivery(): number {
    return (this.#db.prepare("SELECT MAX(n) AS n FROM deliveries").get() as { n: number }).n;
  }
  /** No machine may fill the worker's disk by asking again and again. */
  #store(machine: string, bytes: number): void {
    const { bytes: all } = this.#db.prepare("INSERT INTO stored VALUES (?, ?) ON CONFLICT DO UPDATE SET bytes = bytes + excluded.bytes RETURNING bytes").get(machine, bytes) as { bytes: number };
    if (all > this.#most) throw new Full(`${machine} has sent all the requests it may`);
  }
  #look({ run, seen = {} }: { run: string; seen?: Record<string, number> }): void {
    const note = this.#db.prepare(`INSERT INTO elsewhere SELECT ?1, ?2, ?3 WHERE (SELECT COUNT(*) FROM elsewhere WHERE run = ?1) < ?4 OR EXISTS (SELECT 1 FROM elsewhere WHERE run = ?1 AND journal = ?2)
      ON CONFLICT DO UPDATE SET n = MAX(n, excluded.n)`);
    for (const [journal, n] of Object.entries(seen)) if (journal !== this.journal) note.run(run, journal, n, mostSeen);
  }

  entries(after: number, most = 1_000): Entry[] {
    const rows = this.#db.prepare(`SELECT told.n, told.at, told.machine, told.path, COALESCE(told.body, deliveries.otlp) AS body, told.granted
      FROM told LEFT JOIN deliveries ON deliveries.n = told.delivery WHERE told.n > ? ORDER BY told.n LIMIT ?`).all(after, most) as unknown as (Entry & { granted: number | null })[];
    return rows.map(({ granted, ...entry }) => ({ ...entry, ...(granted === null ? {} : { granted: granted || null }) }));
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
    return this.#ledger.sources(run);
  }
  deliveries(machines: readonly string[]): ReturnType<Ledger["deliveries"]> {
    return this.#ledger.deliveries(machines);
  }
  /** The report from this worker alone. It can be VERIFIED only for a run that never left this worker. */
  report(run: string): Report {
    const report = this.#ledger.report(run);
    const elsewhere = this.#db.prepare("SELECT journal, n FROM elsewhere WHERE run = ? ORDER BY journal").all(run) as { journal: string; n: number }[];
    if (elsewhere.length === 0) return report;
    const problems = elsewhere.map(({ journal, n }): Problem => ({ kind: "absent", detail: `a machine of the run was answered by another worker, up to entry ${n} of its journal ${journal.slice(0, 8)}: only a collector has the reports of both` }));
    return { ...report, verdict: "UNVERIFIED", problems: [...problems, ...report.problems] };
  }

  close(): void {
    this.#ledger.close();
  }
}
