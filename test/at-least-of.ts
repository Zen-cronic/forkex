// What the tests of the calls that are certainly undone after a crash share: the shape of the answer, and machines that
// crash, with the real client and ledger.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { Operation, Report } from "../src/core/ledger.ts";
import { named } from "./memory-of.ts";
import { Process, type Pending } from "./process.ts";
import { World } from "./world.ts";

export type AtLeast = { sure: true; undone: Operation[]; open: Operation[] } | { sure: false; why: string };
export type AtLeastOf = (report: Report) => AtLeast;
/** Loaded when a test asks for it, so that a missing function fails that test and not its whole file. */
export async function loadAtLeast(): Promise<AtLeastOf> {
  const file = new URL("../src/core/memory.ts", import.meta.url);
  assert.ok(existsSync(file), "src/core/memory.ts is not there");
  const { atLeast } = await import(file.href) as { atLeast?: AtLeastOf };
  assert.ok(atLeast, "src/core/memory.ts has no atLeast");
  return atLeast;
}

/** The answers and the operations that these memories hold, read from the clients themselves and never from the ledger. */
export const held = (standing: Iterable<Process>): { answers: Set<string>; operations: Set<string> } => {
  const results = [...standing].flatMap((process) => process.results);
  return { answers: new Set(results.flatMap(({ answer }) => answer ?? [])), operations: new Set(results.map(({ key }) => key)) };
};
/** What is called undone, or open, though a machine in place holds it. */
export function wrongly(said: AtLeast, standing: Iterable<Process>): { undone: string[]; open: string[] } {
  if (!said.sure) return { undone: [], open: [] };
  const { answers, operations } = held(standing);
  return { undone: said.undone.filter((one) => (one.response === null ? operations.has(named(one)) : answers.has(one.response))).map(named), open: said.open.filter((one) => operations.has(named(one))).map(named) };
}

/** `lost`: the ledger has it, and the machine never hears so. `dropped`: the ledger never has it. */
export type Way = "heard" | "lost" | "dropped";
/** A world whose points keep what had not left the machine, so that the copy sends it too, and whose machines can crash. */
export class Crashes extends World {
  #made = 0;
  readonly #new = (): string => `own-${++this.#made}`;
  async saved(machine: string): Promise<{ of: string; at: number; memory: Process }> {
    return { of: machine, at: this.tick(), memory: await this.processes.get(machine)!.copy(this.#new, true) };
  }
  /** A machine made from a point. The one that it replaces crashes, unless the test still plays it. */
  async made(point: { of: string; at: number; memory: Process }, machine: string, replaces?: string): Promise<void> {
    this.processes.set(machine, await point.memory.copy(this.#new, true));
    this.declare({ machine, from: point.of, at: point.at, ...(replaces === undefined ? {} : { replaces }) });
  }
  /** The first message of this kind that the machine has on its way. */
  async send(machine: string, path: string, way: Way = "heard"): Promise<void> {
    const [n] = this.waiting(machine, (pending) => pending.kind === "send" && pending.path.endsWith(path));
    assert.ok(n !== undefined, `control: ${machine} has no ${path} on its way`);
    if (way !== "dropped") this.reach(machine, n);
    if (way === "heard") await this.hear(machine, n);
    else await this.processes.get(machine)!.take({ end: n, value: undefined, failed: true });
  }
  /** It waits a while, and tries again. */
  async waits(machine: string): Promise<void> {
    await this.processes.get(machine)!.take({ end: this.waiting(machine, ({ kind }) => kind === "wait")[0]!, value: undefined, failed: false });
  }
  /** One call under way ends, and nothing is sent. */
  async ends(machine: string, answer: string | null): Promise<void> {
    await this.end(machine, this.waiting(machine, ({ kind }) => kind === "call")[0]!, answer, false);
  }
}
