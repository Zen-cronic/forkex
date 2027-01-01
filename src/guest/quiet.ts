// The agent of the quiet pairs. It plays a list of calls by itself, some of them beside each other, and notes each step, so
// that what two machines both have in memory shows where the one was when the point was saved that the other came from.
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Forkex, kernelHex } from "../client/index.ts";
import { taskOf, type Call } from "../live/quiet-plan.ts";

/** A call asks for its number, its request leaves, its answer is there or will never be, and it is over. */
export interface Step { /** Random, so two machines share a step only when it is older than the point. */ mark: string; step: "asks" | "sent" | "answered" | "over"; call: string; at: number }
export interface State { phase: "ready" | "running" | "done" | "failed"; failure?: string; /** The answers that the agent remembers. */ answers: string[]; steps: Step[]; /** What Forkex's client told it of. */ problems: string[] }
export interface Parts {
  calls: readonly Call[]; forkex: Pick<Forkex, "operation" | "close">;
  /** One model call, sent once. */
  send(task: string, takes: number): Promise<{ id: string }>;
  mark(): string; wait(ms: number): Promise<void>;
}

export class Agent {
  readonly state: State = { phase: "ready", answers: [], steps: [], problems: [] };
  readonly #parts: Parts;
  #begin: () => void = () => {};
  constructor(parts: Parts) {
    this.#parts = parts;
    const begun = new Promise<void>((resolve) => { this.#begin = resolve; });
    begun.then(() => this.#play()).catch((error: unknown) => Object.assign(this.state, { phase: "failed", failure: String(error) }));
  }
  begin(): void { this.#begin(); }

  async #play(): Promise<void> {
    const { calls, forkex, wait } = this.#parts;
    this.state.phase = "running";
    // By then the program that told it to begin is gone from the machine, so no point has it.
    await wait(1_000);
    const all: Promise<void>[] = [];
    for (const [nth, { after, takes, beside }] of calls.entries()) {
      if (!beside) await Promise.all(all);
      await wait(after);
      all.push(this.#call(taskOf(nth), takes));
    }
    await Promise.all(all);
    await forkex.close();
    this.state.phase = "done";
  }
  #note(step: Step["step"], call: string): void { this.state.steps.push({ mark: this.#parts.mark(), step, call, at: Date.now() }); }
  async #call(task: string, takes: number): Promise<void> {
    this.#note("asks", task);
    try {
      const { id } = await this.#parts.forkex.operation("chat", async () => {
        this.#note("sent", task);
        try { return await this.#parts.send(task, takes); } finally { this.#note("answered", task); }
      }, { input: task, responseId: (answer) => answer.id });
      this.state.answers.push(id);
    } catch {
      // As in a copy of a machine whose call was under way: its connection is gone. The agent goes on with its next call.
    }
    this.#note("over", task);
  }
}

if (import.meta.main) {
  // The first process of a machine gets no default for this signal, and would be waited for.
  process.on("SIGTERM", () => process.exit(0));
  const { run, provider, forkex: url, calls } = JSON.parse(readFileSync("/app/config.json", "utf8")) as { run: string; provider: string; forkex: string; calls: Call[] };
  const agent: Agent = new Agent({
    calls, mark: () => kernelHex(4), wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    forkex: new Forkex({ url, run, waits: true, onProblem: (error) => { agent.state.problems.push(String(error)); } }),
    send: async (task, takes) => {
      const answer = await fetch(provider, {
        method: "POST", headers: { "content-type": "application/json", connection: "close" }, signal: AbortSignal.timeout(takes + 3_000),
        body: JSON.stringify({ run, task, delay: takes }),
      });
      if (!answer.ok) throw new Error(`the provider answered ${answer.status}`);
      return (await answer.json()) as { id: string };
    },
  });
  createServer((request, response) => {
    if (request.method === "POST") agent.begin();
    response.end(JSON.stringify(agent.state));
  }).listen(8080, "127.0.0.1");
}
