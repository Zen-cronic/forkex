// The guest side of ForkTallie, for Node agents.
import { openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import { types } from "node:util";
import type { ClaimRequest, PresentRequest, SettleAnswer, SettleRequest } from "../core/ledger.ts";

const source = openSync("/dev/urandom", "r");
/** Random hex from the kernel. Node's own generators repeat in every fork of a process; the kernel reseeds itself. */
export function kernelHex(bytes: number): string {
  const buffer = Buffer.allocUnsafe(bytes);
  if (readSync(source, buffer) !== bytes) throw new Error("the kernel gave too little randomness");
  return buffer.toString("hex");
}

/** Gives forks of one process different span ids. Pass it to the tracer provider as `idGenerator`. */
export class ForkSafeIdGenerator {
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

interface Answer { status: number; text: string }
/** Everything the client takes from outside its own memory, but for the clock that ends a close. A test that supplies it can play a fork exactly. */
export interface Outside {
  send(url: string, body: string): Promise<Answer>;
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
/** The pause after an attempt that got no answer. */
const pauseAfter = (attempt: number): number => Math.min(50 * 2 ** attempt, 1_000);
// Something else may answer at this address, so an answer counts only when it is one the ledger gives.
const isId = (value: unknown): value is string => typeof value === "string" && value !== "";
const settledAs: ReadonlySet<unknown> = new Set(["recorded", "copy", "separate", "unresolved", "conflict"] satisfies SettleAnswer["settled"][]);
interface Loose { granted?: { epoch?: unknown; seq?: unknown } | null; forked?: { epoch?: unknown } | null; settled?: unknown; epoch?: unknown; error?: unknown }
function read({ status, text }: Answer): Loose | null {
  if (status !== 200) throw new Error(`forktallie answered ${status}: ${text}`);
  const answer = JSON.parse(text) as Loose | null;
  // An answer that also names an error may not have reached the ledger, whatever else it says.
  if (answer?.error !== undefined && answer?.error !== null) throw new Error(`forktallie answered with an error: ${text}`);
  return answer;
}

/** One client per machine and run: share it. The ledger takes a second one for a restarted process. */
export class ForkTallie {
  readonly #url: string;
  readonly #run: string;
  #epoch: string | null = null;
  #last = 0;
  /** Where this memory was when it learned that it is in a copy. A claim it sent may have been written before that. */
  #came: PresentRequest["came"] = null;
  /** The first claim makes the epoch, so the ones beside it wait for its name. */
  #first: Promise<unknown> | undefined;
  /** Claimed operations the ledger has not acknowledged as settled, with the settlement when there is one. A fork inherits them. */
  readonly #open = new Map<string, SettleRequest | undefined>();
  readonly #running = new Set<Promise<unknown>>();
  /** Operations that ran with no claim. It only grows, so no report of it can be lost to another. */
  #missed = 0;
  /** Set while one request that says this machine is done is on its way. Nothing may start until that has ended. It never fails. */
  #closing: Promise<unknown> | undefined;
  /** Names the close under way, so that the ledger knows it when it arrives twice. Work that starts makes the next close another one. */
  #closeNonce: string | undefined;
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

  /** One request. It fails only when no answer comes back. */
  async #ask(path: string, body: object): Promise<Answer> {
    // What is still open is told as it is now: this may be a fork, sending again what its source wrote.
    return this.#outside.send(this.#url + path, JSON.stringify({ ...body, open: [...this.#open.keys()], missed: this.#missed }));
  }

  /** `may` is asked before each attempt whether there is still reason to make it, and told how long the pause before it was. */
  async #post(path: string, body: object, may: (paused: number) => boolean, attempts = 3): Promise<Loose | null> {
    let last: unknown;
    // Every call is safe to repeat: the ledger knows it by its nonce.
    for (let attempt = 0, paused = 0; attempt < attempts && may(paused); attempt++) {
      let answer: Answer;
      try {
        answer = await this.#ask(path, body);
      } catch (error) {
        last = error;
        paused = pauseAfter(attempt);
        await this.#outside.wait(paused);
        continue;
      }
      return read(answer);
    }
    throw new Error("forktallie gave no answer to go on", { cause: last });
  }

  async #claim(name: string, input: string): Promise<Claimed> {
    let sends = 0;
    const may = (): boolean => sends++ < mostSends;
    for (;;) {
      const asked: Told<ClaimRequest> = { run: this.#run, epoch: this.#epoch, last: this.#last, nonce: this.#outside.random(16), name, input };
      const answer = await this.#post("/forktallie/claim", asked, may);
      const forkedTo: unknown = answer?.forked?.epoch;
      if (isId(forkedTo)) {
        // This process is a copy. Another claim beside this one may have learned it first.
        if (this.#epoch === asked.epoch) this.#move(forkedTo);
        continue;
      }
      const { epoch, seq } = answer?.granted ?? {};
      if (!isId(epoch) || typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 1) throw new Error("forktallie did not say what it granted");
      this.#epoch ??= epoch;
      if (this.#epoch === epoch) this.#last = Math.max(this.#last, seq);
      // Noted before the work can start, so there is no instant at which a fork could send it and not know it holds it.
      this.#open.set(`${epoch}#${seq}`, undefined);
      return { epoch, seq };
    }
  }

  /** Goes on in the epoch the ledger gave this copy. */
  #move(epoch: string): void {
    if (this.#epoch !== null) this.#came = { epoch: this.#epoch, last: this.#last };
    this.#epoch = epoch;
    this.#last = 0;
  }

  async #settle(key: string, request: SettleRequest, may: (paused: number) => boolean = () => true, attempts?: number): Promise<void> {
    this.#open.set(key, request);
    try {
      const answer = await this.#post("/forktallie/settle", { ...request, current: this.#epoch ?? request.epoch, last: this.#last }, may, attempts);
      if (!settledAs.has(answer?.settled)) throw new Error("forktallie did not say how it settled");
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
    this.#closeNonce = undefined;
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
   * It takes `within` milliseconds at most, asking a ledger that does not answer again and again, and never fails: what
   * stood in the way goes to `onProblem`, and the run stays unverified. An operation that starts meanwhile waits for the
   * answer to one request at most.
   */
  async close({ within = 30_000 }: { within?: number } = {}): Promise<void> {
    const from = performance.now();
    let late = false, waited = 0;
    // No timer fires while a process is busy, so the clock is read as well. A clock that stands still does not count the pauses.
    const inTime = (paused = 0): boolean => {
      waited += paused;
      return !late && waited < within && performance.now() - from < within;
    };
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
    const ended = await Promise.race([limit(), this.#finish(inTime)]);
    if (!ended) this.#onProblem(new Error(`this machine was not closed within ${within} ms, with ${this.#running.size} operation(s) under way`));
  }

  /** Closes when nothing is running any more, unless the time is up first. False when it was. */
  async #finish(inTime: (paused?: number) => boolean): Promise<boolean> {
    const resent = new Set<SettleRequest>();
    let attempt = 0;
    while (inTime()) {
      // Looked for each time: an operation may have come and gone in a pause. One that was refused is not sent for ever.
      const unsent = [...this.#open].find((entry): entry is [string, SettleRequest] => entry[1] !== undefined && !resent.has(entry[1]));
      if (this.#closing) await this.#closing;
      else if (this.#running.size > 0) await Promise.allSettled(this.#running);
      else if (unsent) {
        // One more try for what the ledger did not acknowledge. The nonce makes it safe to send again.
        resent.add(unsent[1]);
        await this.#settle(...unsent, inTime, Infinity);
      } else {
        // Nothing may be awaited between the last look at what is running and this. Between attempts, operations may start.
        let lost: { error: unknown } | undefined;
        this.#closing = this.#present().then((outcome) => {
          lost = outcome;
          this.#closing = undefined;
        });
        await this.#closing;
        if (!lost) return true;
        if (attempt === 0) this.#onProblem(lost.error);
        const pause = pauseAfter(attempt++);
        try {
          await this.#outside.wait(pause);
        } catch (error) {
          this.#onProblem(error);
          return false;
        }
        inTime(pause);
      }
    }
    return false;
  }

  /** Says once that this machine is done. Answers what went wrong when no answer came, for then it is worth another try. */
  async #present(): Promise<{ error: unknown } | undefined> {
    try {
      this.#closeNonce ??= this.#outside.random(16);
      const body: Told<PresentRequest> = { run: this.#run, epoch: this.#epoch, last: this.#last, nonce: this.#closeNonce, came: this.#came };
      let answer: Answer;
      try {
        answer = await this.#ask("/forktallie/present", body);
      } catch (error) {
        return { error };
      }
      const epoch = read(answer)?.epoch;
      if (!isId(epoch)) throw new Error("forktallie did not say which epoch it closed");
      if (this.#epoch !== epoch) this.#move(epoch);
      this.#closeNonce = undefined;
    } catch (error) {
      this.#onProblem(error);
    }
    return undefined;
  }
}
