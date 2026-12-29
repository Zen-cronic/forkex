// The guest side of Forkline, for Node agents.
import { openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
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
interface Claimed { readonly epoch: string; readonly seq: number }
export interface OperationOptions<T> {
  /** What is asked, for the evidence. Only its hash leaves the machine. */
  input?: unknown;
  /** The provider's own id for its answer, such as a message id. Without one, a call in flight at a capture stays unverified. */
  responseId?: (result: T) => string | undefined;
}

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
  /** Operations that ran with no claim since the last one the ledger granted. */
  #missed = 0;
  readonly #onProblem: (error: unknown) => void;

  constructor(options: { url: string; run: string; onProblem?: (error: unknown) => void }) {
    this.#url = options.url.replace(/\/$/, "");
    this.#run = options.run;
    // What the agent does with a problem must not become another one.
    this.#onProblem = (error) => {
      try {
        options.onProblem?.(error);
      } catch {}
    };
  }

  async #post<Answer>(path: string, body: unknown): Promise<Answer> {
    let last: unknown;
    // Both calls are safe to repeat: the ledger knows them by their nonce.
    for (let attempt = 0; attempt < 3; attempt++) {
      let answer: Response;
      try {
        answer = await fetch(this.#url + path, {
          method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify(body), signal: AbortSignal.timeout(1_000),
        });
      } catch (error) {
        last = error;
        await new Promise((resolve) => setTimeout(resolve, 50 * 2 ** attempt));
        continue;
      }
      if (!answer.ok) throw new Error(`forkline answered ${answer.status}: ${await answer.text()}`);
      return (await answer.json()) as Answer;
    }
    throw new Error("forkline cannot be reached", { cause: last });
  }

  async #claim(name: string, input: string): Promise<Claimed> {
    for (;;) {
      const asked: ClaimRequest = { run: this.#run, epoch: this.#epoch, last: this.#last, nonce: kernelHex(16), name, input, missed: this.#missed, open: [...this.#open.keys()] };
      const answer = await this.#post<ClaimAnswer>("/forkline/claim", asked);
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
      this.#missed -= asked.missed;
      return { epoch, seq };
    }
  }

  async #settle(key: string, request: SettleRequest): Promise<void> {
    this.#open.set(key, request);
    try {
      await this.#post<SettleAnswer>("/forkline/settle", { ...request, current: this.#epoch ?? request.epoch, last: this.#last });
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
    const settlement = (outcome: "ok" | "error", response: string | null): SettleRequest =>
      ({ run: this.#run, ...claimed, current: claimed.epoch, last: claimed.seq, nonce: kernelHex(16), outcome, response });
    let result: T;
    try {
      result = await work({ key });
    } catch (error) {
      await this.#settle(key, settlement("error", null));
      throw error;
    }
    let response: string | null = null;
    try {
      const id: unknown = options.responseId?.(result);
      if (typeof id === "string" && id !== "") response = id;
    } catch (error) {
      this.#onProblem(error);
    }
    await this.#settle(key, settlement("ok", response));
    return result;
  }

  /**
   * Waits for the operations under way, then says this machine is done. A run is verified only when every machine in it
   * has closed, one that did nothing since it was forked included. Work after this is not covered until the next close.
   */
  async close(): Promise<void> {
    while (this.#running.size > 0) await Promise.allSettled(this.#running);
    // One more try for what the ledger did not acknowledge. The nonce makes it safe to send again.
    for (const [key, request] of this.#open) if (request) await this.#settle(key, request);
    const missed = this.#missed;
    try {
      const { epoch } = await this.#post<{ epoch: string }>("/forkline/present", {
        run: this.#run, epoch: this.#epoch, last: this.#last, nonce: kernelHex(16), missed, open: [...this.#open.keys()],
      } satisfies PresentRequest);
      if (this.#epoch !== epoch) {
        this.#epoch = epoch;
        this.#last = 0;
      }
      this.#missed -= missed;
    } catch (error) {
      this.#onProblem(error);
    }
  }
}
