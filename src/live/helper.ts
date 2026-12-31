// The programs that whoever starts the live runs gives for their cluster. What such a program prints may have anything in it, so
// it is cleaned before it is cut, and shown on the screen only.
import { spawn } from "node:child_process";
import { basename } from "node:path";
import { without } from "../lineage/clean-text.ts";
export { without };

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
