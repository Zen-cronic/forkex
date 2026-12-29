// The guest side of Forkline, for Node agents.
import { openSync, readSync } from "node:fs";
import { createHash } from "node:crypto";
import type { IdGenerator } from "@opentelemetry/sdk-trace";
import type { ClaimAnswer, ClaimRequest, SettleAnswer, SettleRequest } from "../core/ledger.ts";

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

export interface Operation { readonly epoch: string; readonly seq: number; readonly key: string }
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

  constructor(options: { url: string; run: string }) {
    this.#url = options.url.replace(/\/$/, "");
    this.#run = options.run;
  }

  async #post<Answer>(path: string, body: unknown): Promise<Answer> {
    let last: unknown;
    // Both calls are safe to repeat: the ledger knows them by their nonce.
    for (let attempt = 0; attempt < 4; attempt++) {
      let answer: Response;
      try {
        answer = await fetch(this.#url + path, {
          method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify(body), signal: AbortSignal.timeout(3_000),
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

  async #claim(name: string, input: string): Promise<Operation> {
    for (;;) {
      const asked: ClaimRequest = { run: this.#run, epoch: this.#epoch, last: this.#last, nonce: kernelHex(16), name, input };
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
      return { epoch, seq, key: `${epoch}#${seq}` };
    }
  }

  /** Runs `work` as one accounted operation: claimed before it starts, settled when it ends. */
  async operation<T>(name: string, work: (operation: Operation) => Promise<T>, options: OperationOptions<T> = {}): Promise<T> {
    const input = createHash("sha256").update(JSON.stringify(options.input ?? null)).digest("hex");
    if (this.#epoch === null && this.#first) await this.#first.catch(() => {});
    const claiming = this.#claim(name, input);
    this.#first ??= claiming;
    const operation = await claiming;
    const settle = (outcome: "ok" | "error", response: string | null): Promise<SettleAnswer> =>
      this.#post("/forkline/settle", { run: this.#run, epoch: operation.epoch, seq: operation.seq, nonce: kernelHex(16), outcome, response } satisfies SettleRequest);
    let result: T;
    try {
      result = await work(operation);
    } catch (error) {
      await settle("error", null);
      throw error;
    }
    await settle("ok", options.responseId?.(result) ?? null);
    return result;
  }
}
