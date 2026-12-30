import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { scenarios } from "./client-scenarios.ts";

const file = fileURLToPath(new URL("client-scenarios.ts", import.meta.url));
/** Runs one scenario in its own process, and kills it when it does not come back. */
const play = (scenario: string): Promise<void> => new Promise((resolve, reject) => {
  assert.ok(scenarios[scenario], `no scenario "${scenario}"`);
  execFile(process.execPath, ["--disable-warning=ExperimentalWarning", file, scenario], { timeout: 20_000, killSignal: "SIGKILL" }, (error, _, stderr) => {
    if (!error) resolve();
    else reject(new Error(error.killed ? "it never came back, and was killed" : stderr.trim().slice(0, 600) || `exit code ${error.code}`));
  });
});
const played = (name: string, scenario: string): void => void test(name, () => play(scenario));
const each = (prefix: string, name: (what: string) => string): void => {
  for (const scenario of Object.keys(scenarios)) if (scenario.startsWith(prefix)) played(name(scenario.slice(prefix.length)), scenario);
};

played("a result reaches the caller whichever random draw fails, and nothing is counted silently (A3)", "random throws");
played("the work's own error reaches the caller when random fails (A3)", "random throws, work fails");
played("a result reaches the caller when send throws at once (A3)", "send throws");
played("the work's own error reaches the caller when send throws at once (A3)", "send throws, work fails");
played("a result and an error reach the caller when the pause between attempts fails (A3)", "wait throws");

each("handler: ", (what) => `a problem handler cannot reach the agent: ${what} (A4)`);

each("endless: ", (what) => `a claim gives up after a few requests: ${what} (A5)`);
played("a fork and a fork of a fork still get their claims (A5)", "a fork of a fork claims");

each("close: ", (what) => `a close that fails blocks nothing after it: ${what} (A6)`);

played("a close keeps its limit while an operation runs, and sends nothing late (A7)", "limit: a running operation");
played("a close keeps its limit while a claim has no answer (A7)", "limit: a claim with no answer");
played("a close keeps its limit while a settlement is sent again (A7)", "limit: a settlement sent again");
played("a close keeps its limit while the ledger is told, and new work waits for that to end (A7)", "limit: the present itself");
played("a second close keeps its limit behind a slow one (A7)", "limit: a second close behind a slow one");
