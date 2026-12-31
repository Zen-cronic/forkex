// The programs that whoever starts the live runs gives for their cluster. What such a program prints may have anything in it, so
// it is cleaned before it is cut, and shown on the screen only.
import { spawn } from "node:child_process";
import { basename } from "node:path";

/** Part of a secret from this length on is taken out like the whole of it. */
const shortest = 12;
/** Puts its name in the place of each secret, and of each part of one. */
export function without(text: string, secrets: ReadonlyMap<string, string>): string {
  let left = text;
  for (const [secret, name] of secrets) {
    if (secret === "") continue;
    left = left.replaceAll(secret, name);
    const parts = new Set(Array.from({ length: Math.max(0, secret.length - shortest + 1) }, (_, at) => secret.slice(at, at + shortest)));
    let kept = "", from = 0;
    for (let at = 0; at + shortest <= left.length; at++) {
      if (!parts.has(left.slice(at, at + shortest))) continue;
      let end = at + shortest;
      while (end < left.length && parts.has(left.slice(end + 1 - shortest, end + 1))) end++;
      kept += left.slice(from, at) + name;
      from = end;
      at = end - 1;
    }
    left = kept + left.slice(from);
  }
  return left;
}

/** The message says which program failed and how, and can be kept. `said` is the end of what it printed, for the screen. */
export class HelperFailed extends Error {
  readonly program: string;
  readonly said: string;
  constructor(program: string, how: string, said = "") {
    super(`${program} ${how}`);
    this.program = program;
    this.said = said;
  }
}

/** Runs a program with one argument, in a group of its own, so that Ctrl-C does not end it halfway. No shell reads either of them. */
export function runs(path: string, argument: string, { ms, secrets, printed = false }: { ms: number; secrets: ReadonlyMap<string, string>; printed?: boolean }): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(path, [argument], { detached: true, stdio: ["ignore", printed ? "pipe" : "ignore", "pipe"] });
    const out: Buffer[] = [], name = basename(path);
    let errors = "";
    child.stdout?.on("data", (part: Buffer) => out.push(part));
    // What is dropped here is far from the end, which is all that is shown.
    child.stderr!.setEncoding("utf8").on("data", (part: string) => { errors = (errors + part).slice(-65_536); });
    const failed = (how: string): void => fail(new HelperFailed(name, how, without(errors.trim(), secrets).slice(-400)));
    const timer = setTimeout(() => { failed(`did not end within ${ms / 1000} s`); child.kill(); }, ms);
    child.once("error", (error: NodeJS.ErrnoException) => { clearTimeout(timer); failed(`can't be run (${error.code ?? "for no known reason"})`); });
    // What it leaves running may keep its output open, so only what is printed is waited for.
    child.once(printed ? "close" : "exit", (code: number | null) => {
      clearTimeout(timer);
      if (!printed) child.stderr!.destroy();
      if (code === 0) done(Buffer.concat(out).toString("utf8"));
      else failed(`ended with ${code ?? "a signal"}`);
    });
  });
}
