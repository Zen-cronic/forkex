// The recordings of pairs, kept as one file for each kind of run, with a run on each line. Nothing is left out: unpacked, each
// file is byte for byte as the run wrote it, and its manifest still has the SHA-256 of the others.
//   node src/live/quiet-pack.ts FROM TO
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const kinds = ["without", "quiet", "refused"], files = ["manifest.json", "ledger.json", "receipts.jsonl"], plan = "plan.json";
const linesOf = (text: string): string[] => text.split("\n").filter(Boolean);
/** As the runs write them. */
const textOf = (file: string, held: unknown): string => (file.endsWith(".jsonl") ? (held as unknown[]).map((one) => `${JSON.stringify(one)}\n`).join("") : `${JSON.stringify(held, null, 1)}\n`);

export function pack(from: string, to: string): void {
  const runs = readdirSync(from).filter((name) => name !== plan).sort((one, other) => one.localeCompare(other, "en", { numeric: true }));
  const packed = new Map(kinds.map((kind) => [kind, [] as string[]]));
  for (const run of runs) {
    const held = Object.fromEntries(readdirSync(join(from, run)).sort().map((file) => {
      const text = readFileSync(join(from, run, file), "utf8"), is: unknown = files.includes(file) ? (file.endsWith(".jsonl") ? linesOf(text).map((line) => JSON.parse(line) as unknown) : JSON.parse(text)) : undefined;
      if (is === undefined || textOf(file, is) !== text) throw new Error(`${join(run, file)} would not be the same again`);
      return [file, is];
    }));
    const kind = packed.get(run.replace(/^\d+-/, ""));
    if (!kind) throw new Error(`${run} is no run of a pair`);
    kind.push(`${JSON.stringify({ run, ...held })}\n`);
  }
  mkdirSync(to);
  for (const [kind, lines] of packed) if (lines.length > 0) writeFileSync(join(to, `${kind}.jsonl`), lines.join(""));
  if (existsSync(join(from, plan))) cpSync(join(from, plan), join(to, plan));
}

/** Gives the folder on, or a copy of it with a folder for each run when it is packed. The copy is removed afterwards. */
export function unpacked<Thing>(folder: string, use: (folder: string) => Thing): Thing {
  const packed = kinds.map((kind) => join(folder, `${kind}.jsonl`)).filter((file) => existsSync(file));
  if (packed.length === 0) return use(folder);
  const copy = mkdtempSync(join(tmpdir(), "forkex-pairs-"));
  try {
    if (existsSync(join(folder, plan))) cpSync(join(folder, plan), join(copy, plan));
    for (const line of packed.flatMap((file) => linesOf(readFileSync(file, "utf8")))) {
      const { run, ...held } = JSON.parse(line) as { run: string; [file: string]: unknown };
      if (!/^(\d+-(without|quiet)|refused)$/.test(run) || !Object.keys(held).every((file) => files.includes(file))) throw new Error("a line is not a run of a pair");
      // It fails for a run that is there twice.
      mkdirSync(join(copy, run));
      for (const [file, one] of Object.entries(held)) writeFileSync(join(copy, run, file), textOf(file, one));
    }
    return use(copy);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [from, to] = process.argv.slice(2);
  if (from === undefined || to === undefined) throw new Error("give the folder of the pairs, and a new one for the packed files");
  pack(from, to);
}
