// The guest side of Forkex, for Node agents.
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

/**
 * `key` is another one for every operation, and the same in every copy of the machine that sends the same request. It is
 * absent when the ledger could not be reached and the work ran without a claim.
 */
export interface Operation { readonly key?: string }
/** Whether there is still reason to ask, after a pause of so many ms. `waited` is set when it was told to wait and asks the same again. */
type May = (paused: number, waited?: boolean) => boolean;
/** What a request says besides what every request says. It keeps count of how often it was sent. */
type Told<Request> = Omit<Request, "open" | "missed" | "seen" | "attempt" | "first"> & { attempt: number };
type Sending = Pick<Told<ClaimRequest>, "nonce" | "attempt" | "epoch">;
interface Claimed { readonly epoch: string; readonly seq: number; /** Of the claim. */ readonly nonce: string }
/** What came of asking for a claim. `asking` is there when the ledger may have it though no answer came. */
type Outcome = { claimed: Claimed } | { error: unknown; asking?: Asking };
type Result = Pick<SettleRequest, "outcome" | "response">;
/** A claim. `result` is there once its operation has run without an answer. */
interface Asking {
  readonly told: Told<ClaimRequest>; result?: Result;
  /** Set while its last attempt has no answer. */
  waits?: boolean;
  /** An attempt of it had no answer. Only then may the ledger have known it before, and give a number from that time. */
  lost?: boolean;
  /** Since when it has been told to wait, by the clock, and for how long in all, in ms. */
  held?: { from: number; ms: number };
}
export interface OperationOptions<T> {
  /** What is asked, for the evidence. Only its hash leaves the machine. */
  input?: unknown;
  /** The provider's own id for its answer, such as a message id. Without one, a call that was under way when a point was saved stays unverified. */
  responseId?: (result: T) => string | undefined;
}

interface Answer { status: number; text: string }
/** Everything the client takes from outside its own memory, but for the clock that ends a close. A test that supplies it can play a fork exactly. */
export interface Outside {
  send(url: string, body: string, headers?: Readonly<Record<string, string>>): Promise<Answer>;
  random(bytes: number): string;
  /** `idle` waits do not keep the process alive. */
  wait(ms: number, idle?: boolean): Promise<void>;
}
/** In bytes. No answer of the ledger is nearly as large. */
const mostAnswered = 1024 * 1024;
async function textOf({ body }: Response): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  // Leaving the loop early ends the connection.
  for await (const part of body ?? []) {
    if ((size += part.length) > mostAnswered) throw new Error("the answer is larger than any that forkex gives");
    parts.push(part);
  }
  return Buffer.concat(parts).toString("utf8");
}
const world: Outside = {
  // A kept connection would be dead in a fork.
  send: async (url, body, headers) => {
    const answer = await fetch(url, { method: "POST", headers: { "content-type": "application/json", connection: "close", ...headers }, body, redirect: "manual", signal: AbortSignal.timeout(1_000) });
    // A refusal is one by its status, though its body breaks off.
    return { status: answer.status, text: await textOf(answer).catch((error: unknown) => (answer.status === 200 ? Promise.reject(error) : "")) };
  },
  random: kernelHex,
  wait: (ms, idle) => new Promise((resolve) => {
    // Node takes a longer wait than this for none at all.
    const timer = setTimeout(resolve, Math.min(ms, 2 ** 31 - 1));
    if (idle) timer.unref();
  }),
};

const claimPath = "/forkex/claim", settlePath = "/forkex/settle";
/** Requests one claim may send, however often it is told that it is a fork. */
const mostSends = 8;
/** How long a claim does as it is told and waits, in ms, in all. A little longer than a point may take to be saved. */
const longestHeld = 660_000;
/** Said with each claim of a client that waits. In a header, so that nothing that is kept changes. */
const waitsHeader = { "forkex-waits": "1" };
/** Settlements that are sent again at one time. */
const mostAtOnce = 10;
/** Claims without an answer that are kept, to be sent again at the close. */
const mostUnanswered = 10_000;
const calls = (many: number): string => `${many} call${many === 1 ? "" : "s"}`;
/** Open operations that one request may name. The ledger refuses more. */
const mostOpen = 10_000;
/** One more than the journals that a run may have, so that the report of a run that has more says so. */
const mostSeen = 257;
/** The pause after an attempt that got no answer. */
const pauseAfter = (attempt: number): number => Math.min(50 * 2 ** attempt, 1_000);
// Something else may answer at this address, so an answer counts only when it is one the ledger gives.
const isId = (value: unknown): value is string => typeof value === "string" && value !== "";
const isNumber = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && (value as number) >= least;
const settledAs: ReadonlySet<unknown> = new Set(["recorded", "copy", "separate", "unresolved", "conflict", "deferred"] satisfies SettleAnswer["settled"][]);
interface Loose {
  granted?: { epoch?: unknown; seq?: unknown } | null; forked?: { epoch?: unknown; parent?: unknown; at?: unknown } | null;
  settled?: unknown; epoch?: unknown; error?: unknown; at?: { journal?: unknown; n?: unknown } | null;
  wait?: unknown;
}
/** The ledger will not have this request, however often it is sent. */
class Refusal extends Error {
  readonly status: number;
  constructor(status: number, what: string) {
    super(what);
    this.status = status;
  }
}
/** What a proxy says when it has no answer of the ledger. */
const isLost = (status: number): boolean => status === 502 || status === 503 || status === 504;
function read({ status, text }: Answer): Loose {
  if (status !== 200) {
    const what = `forkex answered ${status}: ${text.slice(0, 500)}`;
    throw status >= 300 && status < 500 ? new Refusal(status, what) : new Error(what);
  }
  const answer = JSON.parse(text) as Loose | null;
  // An answer that also names an error may not have reached the ledger, whatever else it says.
  if (answer?.error !== undefined && answer?.error !== null) throw new Error(`forkex answered with an error: ${text.slice(0, 500)}`);
  const { journal, n } = answer?.at ?? {};
  if ((answer?.at ?? null) !== null && !(isId(journal) && isNumber(n, 1))) throw new Error("forkex did not say which entry its answer is");
  return answer ?? {};
}

/** Without a copy of them all: a close looks before each of its requests, and may have little time. */
function firstOf<Thing, Wanted extends Thing>(all: Iterable<Thing>, wanted: (one: Thing) => one is Wanted): Wanted | undefined;
function firstOf<Thing>(all: Iterable<Thing>, wanted: (one: Thing) => boolean): Thing | undefined;
function firstOf<Thing>(all: Iterable<Thing>, wanted: (one: Thing) => boolean): Thing | undefined {
  for (const one of all) if (wanted(one)) return one;
  return undefined;
}

/** Whole numbers from 1. Those with no gap before them take no room. */
class Numbers {
  count = 0;
  #through = 0;
  readonly #beyond = new Set<number>();
  has(n: number): boolean {
    return n <= this.#through || this.#beyond.has(n);
  }
  add(n: number): void {
    if (this.has(n)) return;
    this.count++;
    this.#beyond.add(n);
    while (this.#beyond.delete(this.#through + 1)) this.#through++;
  }
}

/** One client per machine and run: share it. The ledger takes a second one for a restarted process. */
export class Forkex {
  readonly #url: string;
  readonly #run: string;
  #epoch: string | null = null;
  #last = 0;
  /** Where this memory was when it learned that it is in a copy. A claim it sent may have been written before that. */
  #came: PresentRequest["came"] = null;
  /** No worker has given a number above this one in the epoch, or a claim that may have it is still being sent. */
  #highest = 0;
  /** Claims in this epoch whose last attempt has no answer yet. Each may have been given a number. */
  readonly #sent = new Set<Asking>();
  /** The nonce of the first request of a memory that has no epoch yet. That request may have made one, though no answer came. */
  #first: string | undefined;
  /** The first claim makes the epoch, so the ones beside it wait for its name. False when it got none. */
  #leading: Promise<boolean> | undefined;
  /** First claims that got no answer. */
  #ledInVain = 0;
  /** The numbers of each epoch that were granted to this memory. */
  readonly #granted = new Map<string, Numbers>();
  /** The highest entry of each worker's journal that answered this memory. A fork inherits them. */
  readonly #seen = new Map<string, number>();
  /** Claimed operations the ledger has not acknowledged as settled, with the settlement when there is one. A fork inherits them. */
  readonly #open = new Map<string, Told<SettleRequest> | undefined>();
  /** Settlements that the ledger refused, with what it said. They are not sent again, and stay open. A fork inherits them. */
  readonly #refused = new Map<Told<SettleRequest>, unknown>();
  readonly #running = new Set<Promise<unknown>>();
  /** Operations that ran with no claim. It only grows, so no report of it can be lost to another. */
  #missed = 0;
  /** Open operations that a request could not name, at the most there ever were. They count as missed: by the next request they may have ended. */
  #beyond = 0;
  /** Claims that got no answer, though the ledger may have them. Their operations ran as missed. */
  readonly #unanswered = new Set<Asking>();
  /** Set while one request that says this machine is done is on its way. Nothing may start until that has ended. It never fails. */
  #closing: Promise<unknown> | undefined;
  /** The close under way: its nonce, so that the ledger knows it when it arrives twice. Work that starts makes the next close another one. */
  #close: { nonce: string; attempt: number; /** What it says of the operations, as JSON. */ says: string } | undefined;
  #closes = 0;
  /** Whether its calls wait while a point of this machine is saved. */
  readonly #waits: boolean;
  /** Settlements that are on their way. */
  readonly #settling = new Set<Told<SettleRequest>>();
  /** How often a settlement has left, and the place of each one's last time in that order. */
  #turns = 0;
  readonly #turnOf = new WeakMap<Told<SettleRequest>, number>();
  /** Told once when a settlement leaves, or got its answer, or is given up. */
  readonly #watching = new Set<() => void>();
  /** Set while settlements are sent again for a claim that waits. Others wait for that too before they look what is left. Never fails. */
  #sending: Promise<void> | undefined;
  readonly #outside: Outside;
  readonly #onProblem: (error: unknown) => void;

  /** With `waits`, a call that begins while `run.point` saves a quiet point of this machine waits until that is done. */
  constructor(options: { url: string; run: string; waits?: boolean; onProblem?: (error: unknown) => void }, outside: Outside = world) {
    this.#outside = outside;
    this.#url = options.url.replace(/\/$/, "");
    this.#run = options.run;
    this.#waits = options.waits === true;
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
  async #ask(path: string, told: Sending): Promise<Answer> {
    // Counted before it leaves: a copy that is made meanwhile sends it as another attempt.
    told.attempt++;
    if (told.epoch === null) this.#first ??= told.nonce;
    // What is still open is told as it is now: this may be a fork, sending again what its source wrote.
    // The ledger does not look at that in a settlement, and many calls that end at once would each write it all.
    const held = path === settlePath ? {} : { open: this.#named(), missed: this.#missed + this.#beyond };
    const body = JSON.stringify({ ...told, ...(told.epoch === null ? { first: this.#first } : {}), ...held, seen: Object.fromEntries(this.#seen) });
    const answer = await (this.#waits && path === claimPath ? this.#outside.send(this.#url + path, body, waitsHeader) : this.#outside.send(this.#url + path, body));
    if (isLost(answer.status)) throw new Error(`forkex could not be reached: ${answer.status}`);
    return answer;
  }
  #named(): string[] {
    const keys = [...this.#open.keys()];
    return keys.length > mostOpen ? keys.slice(0, mostOpen) : keys;
  }
  /** What `take` makes of an answer. When it gives nothing, this was no answer of the ledger, and none of it is believed. */
  #believe<Taken>(answer: Answer, take: (said: Loose) => Taken | undefined): Taken {
    const said = read(answer), taken = take(said);
    if (taken === undefined) throw new Error(`forkex gave an answer that does not fit: ${answer.text.slice(0, 500)}`);
    const { journal, n } = (said.at ?? {}) as { journal?: string; n?: number };
    if (journal !== undefined && (this.#seen.has(journal) || this.#seen.size < mostSeen)) this.#seen.set(journal, Math.max(n!, this.#seen.get(journal) ?? 0));
    return taken;
  }

  /**
   * `may` is asked before each attempt whether there is still reason to make it, and told how long the pause before it was.
   * With `again`, an answer that is not the ledger's is as good as none, and the request is sent again.
   * `held` says of an answer for how long to wait and then to send the same once more. That is no attempt: `may` is told so.
   * `before` is done each time between the two.
   */
  async #post<Taken>(path: string, told: () => Sending, take: (said: Loose) => Taken | undefined, may: May, { attempts = 3, again = false, held = (_: Answer): number | undefined => undefined, before = async (): Promise<void> => {} } = {}): Promise<Taken> {
    let last: unknown;
    // Every call is safe to repeat: the ledger knows it by its nonce.
    for (let attempt = 0, paused = 0, waited = false; attempt < attempts && may(paused, waited); attempt++) {
      let answer: Answer | undefined;
      if (waited) {
        await before();
        if (!may(0, true)) break;
      }
      waited = false;
      try {
        const request = told();
        answer = await this.#ask(path, request);
        const ms = held(answer);
        if (ms !== undefined) {
          request.attempt--;
          await this.#outside.wait(ms);
          [attempt, paused, waited] = [attempt - 1, ms, true];
          continue;
        }
        return this.#believe(answer, take);
      } catch (error) {
        if (answer && (!again || answer.status !== 200)) throw error;
        last = error;
        paused = pauseAfter(attempt);
        await this.#outside.wait(paused);
      }
    }
    throw new Error("forkex gave no answer to go on", { cause: last });
  }

  /** Asks for this claim. Undefined when the answer is that this process is a copy, and nothing was granted. */
  async #grant(asking: Asking, may: May): Promise<Claimed | undefined> {
    const { told } = asking;
    /** Whether it has waited for as long as a claim may. The settlements that are sent meanwhile are of that time. */
    const isSpent = (): boolean => asking.held !== undefined && (asking.held.ms >= longestHeld || performance.now() - asking.held.from >= longestHeld);
    let turn = 0;
    // What the ledger doesn't know to be over may be what everybody waits for.
    const before = (): Promise<void> => this.#resend(turn, () => !isSpent() && may(0, true));
    const held = (answer: Answer): number | undefined => {
      if (!this.#waits || answer.status !== 200) return undefined;
      const { wait, granted, forked } = read(answer);
      if (!isNumber(wait, 50) || wait > 500 || granted !== undefined || forked !== undefined) return undefined;
      // Nothing was granted.
      asking.waits = false;
      const since = asking.held ??= { from: performance.now(), ms: 0 };
      if (isSpent()) return undefined;
      since.ms += wait;
      turn = this.#turns;
      return wait;
    };
    const asked = (): Told<ClaimRequest> => {
      if (asking.waits) asking.lost = true;
      asking.waits = true;
      // Sent again, it says what was so when it was written, unless it had no epoch then.
      if (told.epoch === null && this.#epoch !== null) Object.assign(told, { epoch: this.#epoch, last: this.#last });
      if (told.epoch === this.#epoch) {
        told.had = Math.max(this.#last, this.#highest);
        this.#sent.add(asking);
      }
      return told;
    };
    return (await this.#post(claimPath, asked, ({ granted, forked }): { claimed?: Claimed } | undefined => {
      asking.waits = false;
      if (forked) {
        const { epoch, parent, at } = forked;
        if (!isId(epoch) || epoch === told.epoch || (parent !== undefined && parent !== told.epoch) || (at !== undefined && !isNumber(at, 0))) return undefined;
        // Another claim beside this one may have learned it first.
        if (this.#epoch === told.epoch) this.#move(epoch);
        return {};
      }
      const { epoch, seq } = granted ?? {};
      if (!isId(epoch) || !isNumber(seq, 1) || (told.epoch !== null && epoch !== told.epoch)) return undefined;
      // What it claimed before has the numbers up to there.
      if (!asking.lost && seq <= told.last) return undefined;
      const had = this.#granted.get(epoch) ?? new Numbers();
      if (had.has(seq)) {
        // Two workers can give one number to two claims. The one whose answer came first has it.
        told.taken = seq;
        return undefined;
      }
      had.add(seq);
      this.#granted.set(epoch, had);
      this.#epoch ??= epoch;
      if (this.#epoch === epoch) this.#last = Math.max(this.#last, seq);
      this.#sent.delete(asking);
      // Noted before the work can start, so there is no instant at which a fork could send it and not know it holds it.
      this.#open.set(`${epoch}#${seq}`, undefined);
      this.#beyond = Math.max(this.#beyond, this.#open.size - mostOpen);
      return { claimed: { epoch, seq, nonce: told.nonce } };
    }, may, { again: true, held, before })).claimed;
  }

  /** Claims an operation, or says why there is no claim. It never fails. */
  async #claim(name: string, input: string): Promise<Outcome> {
    let sends = 0, asking: Asking | undefined;
    try {
      for (;;) {
        asking = undefined;
        asking = { told: { run: this.#run, epoch: this.#epoch, last: this.#last, nonce: this.#outside.random(16), attempt: 0, name, input, closes: this.#closes } };
        const claimed = await this.#grant(asking, (_, waited) => waited || sends++ < mostSends);
        if (claimed) return { claimed };
      }
    } catch (error) {
      if (asking) this.#gaveUp(asking, error);
      const kept = asking && asking.told.attempt > 0 && !(error instanceof Refusal) && this.#unanswered.size < mostUnanswered;
      if (kept) this.#unanswered.add(asking!);
      return { error, ...(kept ? { asking: asking! } : {}) };
    }
  }

  /**
   * The claim may have a number that this memory never heard. Another worker cannot know that number, so it is told to go
   * on above it. Those under way may have been given numbers below or above it, so they are counted too.
   */
  #gaveUp(asking: Asking, error: unknown): void {
    // One that was refused at once has none.
    if (error instanceof Refusal && asking.told.attempt === 1) this.#sent.delete(asking);
    if (!this.#sent.has(asking)) return;
    this.#highest = Math.max(this.#highest, this.#last) + this.#sent.size;
    this.#sent.clear();
  }

  /** Goes on in the epoch the ledger gave this copy, or learns from a close which one it has had all along. */
  #move(epoch: string): void {
    if (this.#epoch !== null) {
      this.#came = { epoch: this.#epoch, last: this.#last };
      this.#last = this.#highest = 0;
      this.#sent.clear();
      // One that was begun before the copy was made says nothing of the copy.
      this.#close = undefined;
    }
    this.#epoch = epoch;
  }

  async #settle(key: string, request: Told<SettleRequest>, may: May = () => true, attempts?: number, isTold = true): Promise<void> {
    this.#open.set(key, request);
    this.#settling.add(request);
    try {
      const told = (): Told<SettleRequest> => {
        this.#turnOf.set(request, ++this.#turns);
        this.#moved();
        return Object.assign(request, { current: this.#epoch ?? request.epoch, last: this.#last });
      };
      // Several closes can send it at once. What one of them is told is final for all.
      const mayStill = (paused: number): boolean => may(paused) && this.#open.get(key) === request && !this.#refused.has(request);
      await this.#post(settlePath, told, ({ settled }) => (settledAs.has(settled) ? true : undefined), mayStill, attempts === undefined ? {} : { attempts });
      this.#open.delete(key);
      this.#refused.delete(request);
    } catch (error) {
      const settled = this.#open.get(key) !== request;
      if (settled && !(error instanceof Refusal)) return;
      if (error instanceof Refusal && error.status >= 400 && !settled) this.#refused.set(request, error);
      if (isTold || error instanceof Refusal) this.#onProblem(error);
    } finally {
      this.#settling.delete(request);
      this.#moved();
    }
  }
  #moved(): void {
    for (const tell of this.#watching) tell();
    this.#watching.clear();
  }
  /** Sees to it that each settlement without an answer has left once more since that turn, while `may` says that there is time. */
  async #resend(turn: number, may: () => boolean): Promise<void> {
    type Entry = readonly [key: string, request: Told<SettleRequest>];
    const isDue = ([key, request]: Entry): boolean => this.#open.get(key) === request && !this.#refused.has(request) && (this.#turnOf.get(request) ?? 0) <= turn;
    const sendAgain = async (entry: Entry): Promise<void> => {
      while (isDue(entry)) {
        // One that is on its way may be lost, and then leaves again by itself or is given up.
        if (this.#settling.has(entry[1])) await new Promise<void>((resolve) => this.#watching.add(resolve));
        // It was told as a problem when it first failed.
        else await this.#settle(...entry, undefined, 1, false);
      }
    };
    // The oldest is at the end.
    const due = [...this.#open].filter((entry): entry is [string, Told<SettleRequest>] => entry[1] !== undefined && isDue(entry as Entry)).reverse();
    for (;;) {
      while (due.length > 0 && !isDue(due.at(-1)!)) due.pop();
      if (due.length === 0 || !may()) return;
      await (this.#sending ??= Promise.all(due.splice(-mostAtOnce).map(sendAgain)).then(() => { this.#sending = undefined; }));
    }
  }
  /** Settles what was claimed with this result. */
  async #end({ epoch, seq, nonce: claim }: Claimed, result: Result, ...how: [may?: May, attempts?: number]): Promise<void> {
    let nonce: string;
    try {
      nonce = this.#outside.random(16);
    } catch (error) {
      // It stays open and unsettled, which the ledger will not vouch for.
      return this.#onProblem(error);
    }
    await this.#settle(`${epoch}#${seq}`, { run: this.#run, epoch, seq, current: epoch, last: seq, claim, nonce, attempt: 0, ...result }, ...how);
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
    this.#close = undefined;
    let input = "unreadable";
    try {
      input = createHash("sha256").update(JSON.stringify(options.input ?? null)).digest("hex");
    } catch (error) {
      this.#onProblem(error);
    }
    const outcome = await this.#lead(() => this.#claim(name, input));
    const claimed = "claimed" in outcome ? outcome.claimed : undefined;
    if ("error" in outcome) {
      this.#missed++;
      this.#onProblem(outcome.error);
    }
    const settle = async (result: Result): Promise<void> => {
      if (claimed) await this.#end(claimed, result);
      else if ("asking" in outcome && outcome.asking) outcome.asking.result = result;
    };
    let result: T;
    try {
      // The nonce tells two calls apart that were given one number by two workers.
      result = await work(claimed ? { key: `${claimed.epoch}#${claimed.seq}-${claimed.nonce.slice(0, 16)}` } : {});
    } catch (error) {
      await settle({ outcome: "error", response: null });
      throw error;
    }
    let response: string | null = null;
    try {
      const id: unknown = options.responseId?.(result);
      // The ledger refuses an id with half of a letter or a NUL in it, and with the id the whole settlement.
      if (typeof id === "string" && id !== "" && id.isWellFormed() && !id.includes("\0")) response = id;
    } catch (error) {
      this.#onProblem(error);
    }
    await settle({ outcome: "ok", response });
    return result;
  }
  /** Claims, or waits while another operation asks for the first claim of all. If that fails twice, those that waited run without one. */
  async #lead(claim: () => Promise<Outcome>): Promise<Outcome> {
    while (this.#epoch === null && this.#leading) {
      if (!(await this.#leading) && this.#ledInVain >= 2) return { error: new Error("forkex gave no answer to the first claims") };
    }
    const claiming = claim();
    if (this.#epoch === null) {
      const leading: Promise<boolean> = claiming.then((outcome) => {
        const led = "claimed" in outcome;
        if (!led) this.#ledInVain++;
        this.#leading = undefined;
        return led;
      });
      this.#leading = leading;
    }
    return claiming;
  }

  /**
   * Waits for the operations under way, then says this machine is done. A run is verified only when every machine in it
   * has closed, one that did nothing since it was forked included. Close when the work is over: an operation after this
   * opens the machine again, but one that cannot reach the ledger then goes unseen until the next close.
   * It first asks again for every claim that got no answer. It takes `within` milliseconds at most, asking a ledger that
   * does not answer again and again, and never fails: what stood in the way goes to `onProblem`, and the run stays
   * unverified. An operation that starts meanwhile waits for the answer to one request at most.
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
    const last: { cause?: unknown } = {};
    const ended = await Promise.race([limit(), this.#finish(inTime, last)]);
    if (!ended) this.#onProblem(new Error(`this machine was not closed within ${within} ms, with ${calls(this.#running.size)} under way`, last));
    if (this.#refused.size > 0) this.#onProblem(new Error(`forkex refused to settle ${calls(this.#refused.size)} of this machine, so the run stays unverified`, { cause: [...this.#refused.values()][0] }));
  }

  /** Closes when nothing is running any more, unless the time is up first. False when it was, and then `last` has what the last request came to. */
  async #finish(inTime: (paused?: number) => boolean, last: { cause?: unknown }): Promise<boolean> {
    const resent = new Set<object>();
    let attempt = 0;
    while (inTime()) {
      // Looked for each time: an operation may have come and gone in a pause. One that was refused is not sent for ever.
      const unsent = firstOf(this.#open, (entry): entry is [string, Told<SettleRequest>] => entry[1] !== undefined && !this.#refused.has(entry[1]) && !resent.has(entry[1]));
      const unanswered = firstOf(this.#unanswered, (asking) => !resent.has(asking));
      if (this.#closing) await this.#closing;
      else if (this.#running.size > 0) await Promise.allSettled(this.#running);
      else if (unanswered) {
        resent.add(unanswered);
        await this.#again(unanswered, inTime);
      } else if (unsent) {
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
        last.cause = lost.error;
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

  /** Asks once more for a claim that got no answer. Its operation is over, so with a grant it is settled too. */
  async #again(asking: Asking, inTime: (paused?: number) => boolean): Promise<void> {
    try {
      const claimed = await this.#grant(asking, inTime);
      this.#unanswered.delete(asking);
      if (claimed && asking.result) await this.#end(claimed, asking.result, inTime, Infinity);
    } catch (error) {
      this.#gaveUp(asking, error);
      if (error instanceof Refusal) this.#unanswered.delete(asking);
      this.#onProblem(error);
    }
  }

  /** Says once that this machine is done. Answers what went wrong when the ledger did not confirm it, for then it is worth another try. */
  async #present(): Promise<{ error: unknown } | undefined> {
    try {
      const settling = this.#named().flatMap((key) => { const nonce = this.#open.get(key)?.nonce; return nonce === undefined ? [] : [[key, nonce]]; });
      const now = {
        epoch: this.#epoch, granted: Object.fromEntries([...this.#granted].map(([epoch, { count }]) => [epoch, count])),
        unanswered: [...this.#unanswered].map((asking) => asking.told.nonce), settling: Object.fromEntries(settling),
      }, says = JSON.stringify(now);
      // One that says something else than the last one is another close, though no operation came between them.
      if (this.#close?.says !== says) {
        this.#close = { nonce: this.#outside.random(16), attempt: 0, says };
        this.#closes++;
      }
      const { nonce, attempt } = this.#close;
      const told: Told<PresentRequest> = { run: this.#run, ...now, last: this.#last, came: this.#came, closes: this.#closes, nonce, attempt };
      this.#close.attempt++;
      const epoch = this.#believe(await this.#ask("/forkex/present", told), (said) => (isId(said.epoch) ? said.epoch : undefined));
      // Sent before by the machine that this one is a copy of, it doesn't close this one, and no answer says so.
      const inherited = this.#epoch !== epoch && told.attempt > 1;
      if (this.#epoch !== epoch) this.#move(epoch);
      this.#close = undefined;
      if (inherited) return { error: new Error("the close may be one from before this machine was forked, so another one is needed") };
    } catch (error) {
      if (!(error instanceof Refusal)) return { error };
      this.#onProblem(error);
    }
    return undefined;
  }
}
