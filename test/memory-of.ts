// What the tests of specs G and K share: the shapes of the answer, and what an operation is called in them.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import type { Epoch, Operation, Report } from "../src/core/ledger.ts";

export type Memory = { sure: true; remembered: Operation[]; undone: Operation[] | null } | { sure: false; why: string };
export type MemoryOf = (report: Report, machine: string) => Memory;
export type UndoneInRun = { sure: true; undone: Operation[] } | { sure: false; why: string };
export type UndoneIn = (report: Report) => UndoneInRun;
export interface Carried { machine: string; origin: string; response: string }
export type Told = Omit<Report, "epochs"> & { carried: Carried[]; epochs: (Epoch & { lacks: number[] })[] };

/** Loaded when a test asks for it, so that a missing module fails that test and not its whole file. */
async function load(): Promise<{ memoryOf: MemoryOf; undoneIn?: UndoneIn }> {
  const file = new URL("../src/core/memory.ts", import.meta.url);
  assert.ok(existsSync(file), "src/core/memory.ts is not there");
  return await import(file.href) as { memoryOf: MemoryOf };
}
export const loadMemoryOf = async (): Promise<MemoryOf> => (await load()).memoryOf;
export async function loadUndoneIn(): Promise<UndoneIn> {
  const { undoneIn } = await load();
  assert.ok(undoneIn, "src/core/memory.ts has no undoneIn");
  return undoneIn;
}
/** An operation's id. */
export const named = ({ epoch, seq }: { epoch: string; seq: number }): string => `${epoch}#${seq}`;
/** In a close: this memory never learned that it is in a copy. */
export const neverCopied = { came: null };
