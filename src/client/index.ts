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
  /** Operations that ran with no claim since the last one the ledger granted. */
  #missed = 0;
  readonly #onProblem: (error: unknown) => void;

  constructor(options: { url: string; run: string; onProblem?: (error: unknown) => void }) {
    this.#url = options.url.replace(/\/$/, "");
    this.#run = options.run;
    this.#onProblem = options.onProblem ?? (() => {});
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
      const asked: ClaimRequest = { run: this.#run, epoch: this.#epoch, last: this.#last, nonce: kernelHex(16), name, input, missed: this.#missed };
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
      this.#missed -= asked.missed;
      return { epoch, seq };
    }
  }

  /**
   * Runs `work` as one accounted operation: claimed before it starts, settled when it ends.
   * The agent comes first. When the ledger cannot be reached the work still runs, and the run is left unverified:
   * the next claim says how many operations were missed, and an operation that was never settled shows as such.
   */
  async operation<T>(name: string, work: (operation: Operation) => Promise<T>, options: OperationOptions<T> = {}): Promise<T> {
    const input = createHash("sha256").update(JSON.stringify(options.input ?? null)).digest("hex");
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
    const settle = async (outcome: "ok" | "error", response: string | null): Promise<void> => {
      try {
        await this.#post<SettleAnswer>("/forkline/settle", { run: this.#run, ...claimed, nonce: kernelHex(16), outcome, response } satisfies SettleRequest);
      } catch (error) {
        this.#onProblem(error);
      }
    };
    let result: T;
    try {
      result = await work({ key: `${claimed.epoch}#${claimed.seq}` });
    } catch (error) {
      await settle("error", null);
      throw error;
    }
    await settle("ok", options.responseId?.(result) ?? null);
    return result;
  }

  /** Says this machine is done, even when it did nothing since it was forked. Without it, a silent fork leaves the run unverified. */
  async close(): Promise<void> {
    if (this.#epoch === null) return;
    try {
      await this.#post("/forkline/present", { run: this.#run, epoch: this.#epoch, last: this.#last, missed: this.#missed } satisfies PresentRequest);
      this.#missed = 0;
    } catch (error) {
      this.#onProblem(error);
    }
  }
}
