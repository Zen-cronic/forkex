// A process that runs the real client, whose every contact with the outside is a pending thing the test ends as it likes.
// It can be copied at any await, as a Point copies it: a new client is given the same inputs up to that instant.
import assert from "node:assert/strict";
import { Forkex, type Outside } from "../src/client/index.ts";

export type Kind = "send" | "call" | "wait" | "limit";
export interface Pending {
  kind: Kind; path: string; body: string; end: (value: unknown, failed: boolean) => void;
  /** Set once the other side has it. A fork's connection is dead by then, though the answer may be in its memory. */
  reached?: { answer: unknown }; dead?: boolean;
  /** The answer had arrived in the memory that was copied, and nobody had read it yet: every copy can still read it. */
  buffered?: boolean;
  unseen: boolean;
}
type Input = { do: "start" | "close" } | { end: number; value: unknown; failed: boolean };
/** The operation that a key is for, as the ledger names it: EPOCH#NUMBER. What a key has after that tells two calls of one number apart. */
export const operationOf = (key: string): string => /^.*?#\d+/s.exec(key)?.[0] ?? key;
/** A call whose result is in this memory: the answer's id, or null if the caller could not read it, and the operation it was for. */
export interface Remembered { answer: string | null; key: string; unseen: boolean }
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export class Process {
  readonly inputs: Input[] = [];
  readonly randoms: string[] = [];
  readonly pending = new Map<number, Pending>();
  plan: ("start" | "close")[];
  /** Whether anything this memory sent ever reached the ledger. */
  known = false;
  /** The results this memory holds, in the order they came. */
  readonly results: Remembered[] = [];
  /** The grants it read after it had moved to a newer epoch than theirs: they were buffered when it was copied. */
  late = 0;
  #epoch: string | undefined;
  #next = 0;
  #drawn = 0;
  #closes = 0;
  readonly #client: Forkex;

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
    this.#client = new Forkex({ url: "", run: "r" }, outside);
    this.#call = (key) => later("call", key ?? "", "", key === undefined && this.#closes > 0) as Promise<string | null>;
  }
  readonly #call: (key: string | undefined) => Promise<string | null>;

  /** One input from outside. Everything the process does follows from these. */
  async take(input: Input): Promise<void> {
    this.inputs.push(input);
    if ("end" in input) {
      const { end, kind, path, body, unseen } = this.pending.get(input.end)!;
      this.pending.delete(input.end);
      if (kind === "call" && !input.failed) this.results.push({ answer: input.value as string | null, key: operationOf(path), unseen });
      if (kind === "send" && !input.failed) this.#read(path, body, (input.value as { text: string }).text);
      end(input.value, input.failed);
    } else if (input.do === "close") {
      this.#closes++;
      void this.#client.close();
    } else void this.#client.operation("chat", ({ key }) => this.#call(key), { responseId: (id) => id ?? undefined }).catch(() => {});
    await settled();
  }
  /** Follows the epoch that the client goes on in, as the client itself does. */
  #read(path: string, body: string, text: string): void {
    const { granted, forked, epoch } = JSON.parse(text.startsWith("{") ? text : "{}") as { granted?: { epoch: string }; forked?: { epoch: string }; epoch?: string };
    if (path.endsWith("/present")) this.#epoch = epoch ?? this.#epoch;
    else if (forked) {
      // Another claim may have told it first, and then the client leaves this answer alone.
      if (this.#epoch === (JSON.parse(body) as { epoch: string | null }).epoch) this.#epoch = forked.epoch;
    } else if (granted) {
      this.#epoch ??= granted.epoch;
      if (granted.epoch !== this.#epoch) this.late++;
    }
  }
  /**
   * `queued` lets the fork send for itself what had not left its source, as it was written then. `buffered` says of each
   * answer on its way whether it had arrived in the memory that is copied.
   */
  async copy(fresh: () => string, queued: boolean, buffered: (pending: Pending) => boolean = () => false): Promise<Process> {
    const twin = new Process([...this.plan], fresh, this.randoms);
    for (const input of this.inputs) await twin.take(input);
    twin.known = this.known;
    for (const [n, own] of this.pending) {
      const { kind, reached, dead } = own;
      const pending = twin.pending.get(n)!;
      assert.equal(pending.body, this.pending.get(n)!.body, "the copy is exact");
      if (reached) pending.reached = reached;
      if (kind === "send" && reached && !dead) pending.buffered = own.buffered === true || buffered(own);
      pending.dead = dead === true || (reached !== undefined && !pending.buffered) || (kind === "send" && !reached && !queued);
    }
    return twin;
  }
  /** Its machine sleeps and wakes: the memory carries on, and every connection is dead. */
  cut(queued: boolean, buffered: (pending: Pending) => boolean = () => false): void {
    for (const pending of this.pending.values()) {
      if (pending.kind === "send" && pending.reached && !pending.dead) pending.buffered ||= buffered(pending);
      if (pending.reached ? !pending.buffered : pending.kind === "send" && !queued) pending.dead = true;
    }
  }
}
