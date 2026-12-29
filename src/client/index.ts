// The guest side of Forkline, for Node agents.
import { openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { types } from "node:util";
import type { IdGenerator } from "@opentelemetry/sdk-trace";
import type { ClaimAnswer, ClaimRequest, PresentRequest, SettleAnswer, SettleRequest } from "../core/ledger.ts";

const source = openSync("/dev/urandom", "r");
/** Random hex from the kernel. Node's own generators repeat in every fork of a process; the kernel reseeds itself. */
export function kernelHex(bytes: number): string {
  const buffer = Buffer.allocUnsafe(bytes);
  if (readSync(source, buffer) !== bytes) throw new Error("the kernel gave too little randomness");
  return buffer.toString("hex");
}

/** Gives forks of one process different span ids. Pass it to the tracer provider as `idGenerator`. */
export class ForkSafeIdGenerator implements IdGenerator {
  generateTraceId = (): string => kernelHex(16);
  generateSpanId = (): string => kernelHex(8);
}

/**
 * Options for the OTLP exporter in a machine that may be forked. A fork has a new address, so a connection its source
 * kept open is dead in it, and the exporter would wait on it until it times out.
 */
export const forkSafeExport = { httpAgentOptions: { keepAlive: false } } as const;

/** `key` is absent when the ledger could not be reached and the work ran without a claim. */
export interface Operation { readonly key?: string }
/** What a request says besides what every request says. */
type Told<Request> = Omit<Request, "open" | "missed">;
interface Claimed { readonly epoch: string; readonly seq: number }
export interface OperationOptions<T> {
  /** What is asked, for the evidence. Only its hash leaves the machine. */
  input?: unknown;
  /** The provider's own id for its answer, such as a message id. Without one, a call in flight at a capture stays unverified. */
  responseId?: (result: T) => string | undefined;
}

/** Everything the client takes from outside its own memory. A test that supplies it can play a fork exactly. */
export interface Outside {
  send(url: string, body: string): Promise<{ status: number; text: string }>;
  random(bytes: number): string;
  /** `idle` waits do not keep the process alive. */
  wait(ms: number, idle?: boolean): Promise<void>;
}
const world: Outside = {
  // A kept connection would be dead in a fork.
  send: async (url, body) => {
    const answer = await fetch(url, { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body, signal: AbortSignal.timeout(1_000) });
    return { status: answer.status, text: await answer.text() };
  },
  random: kernelHex,
  wait: (ms, idle) => new Promise((resolve) => {
    // Node takes a longer wait than this for none at all.
    const timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1));
    if (idle) timer.unref();
  }),
};

/** Requests one claim may send, however often it is told that it is a fork. */
const mostSends = 8;

/** One client per machine and run: share it. The ledger takes a second one for a restarted process. */
export class Forkline {
  readonly #url: string;
  readonly #run: string;
  #epoch: string | null = null;
  #last = 0;
  /** The first claim makes the epoch, so the ones beside it wait for its name. */
  #first: Promise<unknown> | undefined;
  /** Claimed operations the ledger has not acknowledged as settled, with the settlement when there is one. A fork inherits them. */
  readonly #open = new Map<string, SettleRequest | undefined>();
  readonly #running = new Set<Promise<unknown>>();
  /** Operations that ran with no claim. It only grows, so no report of it can be lost to another. */
  #missed = 0;
  /** Set while the ledger is being told this machine is done. Nothing may start until that has ended. It never fails. */
  #closing: Promise<void> | undefined;
  readonly #outside: Outside;
  readonly #onProblem: (error: unknown) => void;

  constructor(options: { url: string; run: string; onProblem?: (error: unknown) => void }, outside: Outside = world) {
    this.#outside = outside;
    this.#url = options.url.replace(/\/$/, "");
    this.#run = options.run;
    // What the agent does with a problem must not become another one.
    this.#onProblem = (error) => {
      try {
        const returned: unknown = options.onProblem?.(error);
        // Only a real promise can fail with nobody listening. Anything else that has a `then` is left alone.
        if (types.isPromise(returned)) Promise.prototype.then.call(returned, undefined, () => {});
      } catch {}
    };
  }

  /** `may` is asked before each attempt whether there is still reason to make it. */
  async #post<Answer>(path: string, body: object, may: () => boolean = () => true): Promise<Answer> {
    let last: unknown;
    // Every call is safe to repeat: the ledger knows it by its nonce.
    for (let attempt = 0; attempt < 3 && may(); attempt++) {
      let answer: { status: number; text: string };
      try {
        // What is still open is told as it is now: this may be a fork, sending again what its source wrote.
        answer = await this.#outside.send(this.#url + path, JSON.stringify({ ...body, open: [...this.#open.keys()], missed: this.#missed }));
      } catch (error) {
        last = error;
        await this.#outside.wait(50 * 2 ** attempt);
        continue;
      }
      if (answer.status !== 200) throw new Error(`forkline answered ${answer.status}: ${answer.text}`);
      return JSON.parse(answer.text) as Answer;
    }
    throw new Error("forkline gave no answer to go on", { cause: last });
  }

  async #claim(name: string, input: string): Promise<Claimed> {
    let sends = 0;
    const may = (): boolean => sends++ < mostSends;
    for (;;) {
      const asked: Told<ClaimRequest> = { run: this.#run, epoch: this.#epoch, last: this.#last, nonce: this.#outside.random(16), name, input };
      const answer = await this.#post<ClaimAnswer>("/forkline/claim", asked, may);
      if ("forked" in answer) {
        // This process is a copy. Another claim beside this one may have learned it first.
        if (this.#epoch === asked.epoch) {
          this.#epoch = answer.forked.epoch;
          this.#last = 0;
        }
        continue;
      }
      const { epoch, seq } = answer.granted;
      this.#epoch ??= epoch;
      if (this.#epoch === epoch) this.#last = Math.max(this.#last, seq);
      // Noted before the work can start, so there is no instant at which a fork could send it and not know it holds it.
      this.#open.set(`${epoch}#${seq}`, undefined);
      return { epoch, seq };
    }
  }

  async #settle(key: string, request: SettleRequest, may?: () => boolean): Promise<void> {
    this.#open.set(key, request);
    try {
      await this.#post<SettleAnswer>("/forkline/settle", { ...request, current: this.#epoch ?? request.epoch, last: this.#last }, may);
      this.#open.delete(key);
    } catch (error) {
      this.#onProblem(error);
    }
  }

  /**
   * Runs `work` as one accounted operation: claimed before it starts, settled when it ends. `work` must send one
   * request: turn off the retries of the SDK it calls, and retry around `operation` instead.
   * The agent comes first. When the ledger cannot be reached the work still runs, and the run is left unverified.
   */
  operation<T>(name: string, work: (operation: Operation) => Promise<T>, options: OperationOptions<T> = {}): Promise<T> {
    const running = this.#operate(name, work, options);
    this.#running.add(running);
    const over = (): void => void this.#running.delete(running);
    running.then(over, over);
    return running;
  }

  async #operate<T>(name: string, work: (operation: Operation) => Promise<T>, options: OperationOptions<T>): Promise<T> {
    while (this.#closing) await this.#closing;
    let input = "unreadable";
    try {
      input = createHash("sha256").update(JSON.stringify(options.input ?? null)).digest("hex");
    } catch (error) {
      this.#onProblem(error);
    }
    if (this.#epoch === null && this.#first) await this.#first.catch(() => {});
    const claiming = this.#claim(name, input);
    if (this.#epoch === null) this.#first = claiming;
    let claimed: Claimed;
    try {
      claimed = await claiming;
    } catch (error) {
      this.#missed++;
      this.#onProblem(error);
      return work({});
    }
    const key = `${claimed.epoch}#${claimed.seq}`;
    const settle = async (outcome: "ok" | "error", response: string | null): Promise<void> => {
      let nonce: string;
      try {
        nonce = this.#outside.random(16);
      } catch (error) {
        // It stays open and unsettled, which the ledger will not vouch for.
        return this.#onProblem(error);
      }
      await this.#settle(key, { run: this.#run, ...claimed, current: claimed.epoch, last: claimed.seq, nonce, outcome, response });
    };
    let result: T;
    try {
      result = await work({ key });
    } catch (error) {
      await settle("error", null);
      throw error;
    }
    let response: string | null = null;
    try {
      const id: unknown = options.responseId?.(result);
      if (typeof id === "string" && id !== "") response = id;
    } catch (error) {
      this.#onProblem(error);
    }
    await settle("ok", response);
    return result;
  }

  /**
   * Waits for the operations under way, then says this machine is done. A run is verified only when every machine in it
   * has closed, one that did nothing since it was forked included. Close when the work is over: an operation after this
   * opens the machine again, but one that cannot reach the ledger then goes unseen until the next close.
   * It takes `within` milliseconds at most and never fails: what stood in the way goes to `onProblem`, and the run stays
   * unverified. When only the ledger's answer is still to come by then, the next operation waits for that.
   */
  async close({ within = 30_000 }: { within?: number } = {}): Promise<void> {
    let late = false;
    const limit = async (): Promise<boolean> => {
      try {
        await this.#outside.wait(within, true);
      } catch (error) {
        // With no clock there is no limit to keep, so the time is up.
        this.#onProblem(error);
      }
      late = true;
      return false;
    };
    const ended = await Promise.race([limit(), this.#finish(() => !late)]);
    if (!ended) this.#onProblem(new Error(`this machine was not closed within ${within} ms, with ${this.#running.size} operation(s) under way`));
  }

  /** Closes when nothing is running any more, unless the time is up first. False when it was. */
  async #finish(inTime: () => boolean): Promise<boolean> {
    let resent = false;
    // Nothing may be awaited between the last look at what is running and the start of the close.
    while (this.#closing || this.#running.size > 0 || !resent) {
      if (!inTime()) return false;
      if (this.#closing) await this.#closing;
      else if (this.#running.size > 0) await Promise.allSettled(this.#running);
      else {
        // One more try for what the ledger did not acknowledge. The nonce makes it safe to send again.
        resent = true;
        for (const [key, request] of [...this.#open]) if (request && inTime()) await this.#settle(key, request, inTime);
      }
    }
    if (!inTime()) return false;
    // Cleared in a later step even when the close fails at once, so never before it is set.
    this.#closing = this.#present().then(() => void (this.#closing = undefined));
    await this.#closing;
    return true;
  }

  async #present(): Promise<void> {
    try {
      const { epoch } = await this.#post<{ epoch: string }>("/forkline/present", {
        run: this.#run, epoch: this.#epoch, last: this.#last, nonce: this.#outside.random(16),
      } satisfies Told<PresentRequest>);
      if (typeof epoch !== "string") throw new Error("forkline did not say which epoch it closed");
      if (this.#epoch !== epoch) {
        this.#epoch = epoch;
        this.#last = 0;
      }
    } catch (error) {
      this.#onProblem(error);
    }
  }
}
