// A run whose machines run the real client against a real ledger, message by message.
import assert from "node:assert/strict";
import { Ledger, type Expected } from "../src/core/ledger.ts";
import { tell } from "../src/service/server.ts";
import { Process, type Pending } from "./process.ts";

/** Machines that run the real client, and a real ledger. The test says when each message arrives and each call ends. */
export class World {
  readonly ledger = new Ledger(":memory:", () => ++this.#clock);
  readonly processes = new Map<string, Process>();
  /** What each machine sent, and what the ledger answered. */
  readonly sent: { machine: string; path: string; body: any; answer: any }[] = [];
  #clock = 0;
  #drawn = 0;
  readonly #fresh = (): string => `value-${++this.#drawn}`;

  constructor() {
    this.processes.set("A", new Process([], this.#fresh));
    this.ledger.expect("r", [{ machine: "A", from: null }]);
  }
  #of(machine: string): Process {
    return this.processes.get(machine)!;
  }
  /** What a message is answered, when a machine is declared, and what time it is. A run over several workers has its own. */
  answer(machine: string, path: string, body: string): object | undefined {
    return tell(this.ledger, machine, path, body);
  }
  declare(machine: Expected): void {
    this.ledger.expect("r", [machine]);
  }
  tick(): number {
    return ++this.#clock;
  }
  waiting(machine: string, accept: (pending: Pending) => boolean): number[] {
    return [...this.#of(machine).pending].filter(([, pending]) => accept(pending)).map(([n]) => n);
  }
  /** The ledger gets the message. Its answer is on the way. */
  reach(machine: string, n: number): void {
    const pending = this.#of(machine).pending.get(n)!;
    const answer = this.answer(machine, pending.path, pending.body);
    this.sent.push({ machine, path: pending.path, body: JSON.parse(pending.body), answer });
    pending.reached = { answer: { status: 200, text: JSON.stringify(answer) } };
  }
  /** The machine gets the answer, or finds its connection dead. */
  async hear(machine: string, n: number): Promise<void> {
    const { dead, reached } = this.#of(machine).pending.get(n)!;
    await this.#of(machine).take({ end: n, value: dead ? undefined : reached!.answer, failed: dead === true });
  }
  /** Plays all that these messages lead to, until nothing of them is left on the way. */
  async run(machine: string, accept: (pending: Pending) => boolean = () => true): Promise<void> {
    for (;;) {
      const [next] = this.waiting(machine, (pending) => pending.kind === "wait" || (pending.kind === "send" && accept(pending)));
      if (next === undefined) return;
      const pending = this.#of(machine).pending.get(next)!;
      if (pending.kind === "wait") await this.#of(machine).take({ end: next, value: undefined, failed: false });
      else {
        if (!pending.dead && !pending.reached) this.reach(machine, next);
        await this.hear(machine, next);
      }
    }
  }
  /** Starts an operation, and gives its claim, which nobody has yet. */
  async claim(machine: string): Promise<number> {
    await this.#of(machine).take({ do: "start" });
    return Math.max(...this.waiting(machine, ({ path }) => path.endsWith("/claim")));
  }
  /** Starts an operation whose call is under way, and gives that call. */
  async begin(machine: string): Promise<number> {
    await this.claim(machine);
    await this.run(machine);
    return Math.max(...this.waiting(machine, ({ kind }) => kind === "call"));
  }
  /** The call ends with this answer. Its settlement is sent only if the test lets it go. */
  async end(machine: string, call: number, answer: string | null, settle = true): Promise<void> {
    await this.#of(machine).take({ end: call, value: answer, failed: false });
    if (settle) await this.run(machine);
  }
  async work(machine: string, answer: string): Promise<void> {
    await this.end(machine, await this.begin(machine), answer);
  }
  /** Every call under way ends, with these answers in turn. */
  async finish(machine: string, ...answers: string[]): Promise<void> {
    const calls = this.waiting(machine, ({ kind }) => kind === "call");
    assert.equal(calls.length, answers.length, `control: calls under way in ${machine}`);
    for (const [index, call] of calls.entries()) await this.end(machine, call, answers[index]!);
  }
  async close(...machines: string[]): Promise<void> {
    for (const machine of machines) {
      await this.#of(machine).take({ do: "close" });
      await this.run(machine);
    }
  }
  /** A point of the machine: its memory as it is now. */
  async point(machine: string): Promise<{ of: string; at: number; memory: Process }> {
    return { of: machine, at: this.tick(), memory: await this.#of(machine).copy(this.#fresh, false) };
  }
  async from(point: { of: string; at: number; memory: Process }, machine: string, replaces?: string): Promise<void> {
    this.processes.set(machine, await point.memory.copy(this.#fresh, false));
    this.declare({ machine, from: point.of, at: point.at, ...(replaces === undefined ? {} : { replaces }) });
  }
}
