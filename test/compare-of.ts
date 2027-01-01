// What the tests of `forkex compare` share: a run in a real ledger behind the real host service, the provider's list of
// stored calls as a file, and the command as a process. Everything in the lists is made up.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Ledger, type Outcome, type Report } from "../src/core/ledger.ts";
import { serve, tell } from "../src/service/server.ts";

export type Kind = "same" | "twice" | "unreported" | "outside" | "unlisted" | "open";
export interface Found { kind: Kind; response: string | null; call: string | null; machine: string | null }
export interface Compared { run: string; verdict: Report["verdict"]; calls: number; records: number; complete: boolean; agrees: boolean; found: Found[] }
/** A record of the provider's list, as far as it is read. `key` is null for one without `metadata.forkex`. */
export interface Listed { id: string; key: string | null }
/** `complete`: the last page said that there are no more. The records are one run's, and none is in there twice. */
export type CompareList = (report: Report, records: readonly Listed[], complete: boolean) => Compared;
/** Loaded when a test asks for it, so that a missing module fails that test and not its whole file. */
export async function loadCompareList(): Promise<CompareList> {
  const file = new URL("../src/core/compare-list.ts", import.meta.url);
  assert.ok(existsSync(file), "src/core/compare-list.ts is not there");
  const { compareList } = await import(file.href) as { compareList?: CompareList };
  assert.ok(compareList, "src/core/compare-list.ts has no compareList");
  return compareList;
}

const scratch = mkdtempSync(join(tmpdir(), "forkex-compare-")), servers: Server[] = [];
export function endAll(): void {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(scratch, { recursive: true, force: true });
}

/** What the agent sends along as the call's key: the call's ID, and 16 characters that the client drew. */
export const keyOf = (call: string, drawn = "7471e2a9bd3245c3"): string => `${call}-${drawn}`;

/** A run told by hand, as the client tells it. */
export class Run {
  readonly ledger: Ledger;
  readonly name: string;
  #drawn = 0;
  readonly #at = new Map<string, { epoch: string | null; last: number }>();
  constructor(name = "night", limits: { problems?: number } = {}) {
    this.name = name;
    this.ledger = new (Ledger as unknown as new (path: string, now: undefined, limits: object) => Ledger)(":memory:", undefined, limits);
  }
  #say(machine: string, path: string, body: object): any {
    return tell(this.ledger, machine, `/forkex/${path}`, JSON.stringify({ run: this.name, missed: 0, open: [], nonce: `nonce-${++this.#drawn}`, ...body }));
  }
  #of(machine: string): { epoch: string | null; last: number } {
    const at = this.#at.get(machine) ?? { epoch: null, last: 0 };
    if (!this.#at.has(machine)) this.ledger.expect(this.name, [{ machine, from: null }]);
    this.#at.set(machine, at);
    return at;
  }
  /** A call that is registered, and of which nobody has said what came. Gives its ID. */
  begin(machine = "mch_a"): string {
    const at = this.#of(machine), { granted } = this.#say(machine, "claim", { ...at, name: "chat", input: "h" });
    Object.assign(at, { epoch: granted.epoch, last: granted.seq });
    return `${granted.epoch}#${granted.seq}`;
  }
  end(call: string, response: string | null, outcome: Outcome = "ok", machine = "mch_a"): void {
    const { epoch, last } = this.#of(machine), cut = call.lastIndexOf("#");
    this.#say(machine, "settle", { epoch: call.slice(0, cut), seq: Number(call.slice(cut + 1)), current: epoch, last, outcome, response });
  }
  call(response: string | null, outcome: Outcome = "ok", machine = "mch_a"): string {
    const call = this.begin(machine);
    this.end(call, response, outcome, machine);
    return call;
  }
  close(machine = "mch_a"): this {
    this.#say(machine, "present", { ...this.#of(machine), came: null });
    return this;
  }
}
/** A closed run with these answers, and its calls. */
export function plain(answers: readonly string[] = ["chatcmpl-1", "chatcmpl-2"], name?: string): { run: Run; calls: string[] } {
  const run = new Run(name), calls = answers.map((answer) => run.call(answer));
  run.close();
  assert.equal(run.ledger.report(run.name).verdict, "VERIFIED", "control");
  return { run, calls };
}

/** What the provider has of each call besides, and what must never be seen anywhere. */
export const canaries = ["PROMPTCANARY", "ANSWERCANARY", "METACANARY", "MODELCANARY", "CALLERCANARY", "FINGERCANARY"] as const;
type Raw = Record<string, unknown>;
/** A record as OpenAI lists it. Its texts have what could be taken for the end of a page. */
export const record = (id: unknown, key: string | null = null, run: string | null = "night", more: Raw = {}): Raw => ({
  object: "chat.completion", id, model: "MODELCANARY-mini", created: 1_798_000_000, request_id: "req_FINGERCANARY", system_fingerprint: "fp_FINGERCANARY",
  input_user: "CALLERCANARY", tool_choice: null, usage: { total_tokens: 12, completion_tokens: 4, prompt_tokens: 8 },
  input: [{ role: "user", content: "PROMPTCANARY: say }{ or \"]}\" and \\ then {\"data\": [], \"has_more\": true}\n" }],
  choices: [{ index: 0, message: { role: "assistant", content: "ANSWERCANARY }\n{ \\\" \u{1f642}" }, finish_reason: "stop" }],
  metadata: { note: "METACANARY", ...(key === null ? {} : { forkex: key }), ...(run === null ? {} : { run }) }, ...more,
});
export const page = (records: readonly unknown[], more: unknown = false): Raw => ({ object: "list", data: records, first_id: "FINGERCANARY", last_id: "FINGERCANARY", has_more: more });

let files = 0;
export const write = (content: string | Uint8Array): string => {
  const file = join(scratch, `list-${++files}.json`);
  writeFileSync(file, content);
  return file;
};
/** The host service for this ledger, and all that it was asked. */
export async function host(ledger: Ledger): Promise<{ url: string; heard: string[] }> {
  const heard: string[] = [], real = serve(ledger, { whoIs: async () => undefined, isHost: () => true });
  const server = createServer((asked, answer) => {
    heard.push(`${asked.method} ${asked.url} ${asked.rawHeaders.join(" ")}`);
    real.emit("request", asked, answer);
  });
  servers.push(server);
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, heard };
}
export interface Said { code: number | null; out: string; err: string; lines: string[]; heard: string[] }
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url)), onlyFake = new URL("only-fake.ts", import.meta.url).href;
/** Runs the command. It can reach the service at `url`, and nothing else. Nothing of the prompts and answers may come out, whatever happens. */
export async function command(args: readonly string[], url: string, env: Record<string, string> = {}): Promise<Said> {
  const { FORKEX_SERVICE: _, FORKEX_COLLECT_TOKEN: __, ...rest } = process.env, left = join(scratch, `left-${++files}.txt`);
  return await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, ["--no-warnings", "--import", onlyFake, cli, ...args], { env: { ...rest, FORKEX_SERVICE: url, LEFT: left, ...env }, timeout: 30_000, maxBuffer: 2 ** 27 }, (_error, out, err) => {
      try {
        for (const canary of canaries) assert.ok(!(out + err).includes(canary), `a part of a stored call is printed: ${canary}`);
        assert.ok(!existsSync(left), `it wanted to reach ${existsSync(left) ? readFileSync(left, "utf8").trim() : ""}`);
        resolve({ code: child.exitCode, out, err, lines: out.split("\n").filter((line) => line !== ""), heard: [] });
      } catch (error) {
        reject(error);
      }
    });
  });
}
/** Compares the run with this file, or with these pages, one on each line. */
export async function compare(run: Run, list: string | readonly Raw[], ...more: string[]): Promise<Said> {
  const { url, heard } = await host(run.ledger), file = typeof list === "string" ? list : write(list.map((one) => JSON.stringify(one)).join("\n"));
  const said = await command(["compare", run.name, "--with", file, ...more], url);
  return { ...said, heard };
}
const kinds = ["same", "twice", "unreported", "outside", "unlisted", "open"];
/** The lines about single calls, each of which begins with its kind. */
export const about = ({ lines }: Said): string[] => lines.filter((line) => kinds.includes(/^\s*(\w+)/.exec(line)?.[1] ?? ""));
/** The whole answer of --json. That the other form says the same, with the same exit code, is checked along with it. */
export async function asked(run: Run, list: string | readonly Raw[]): Promise<Compared> {
  const [json, text] = [await compare(run, list, "--json"), await compare(run, list)];
  assert.ok(json.code === 0 || json.code === 1, `it exits ${json.code}: ${json.err.slice(0, 200)}`);
  const answer = JSON.parse(json.out) as Compared;
  assert.deepEqual(Object.keys(answer).sort(), ["agrees", "calls", "complete", "found", "records", "run", "verdict"]);
  for (const one of answer.found) assert.deepEqual(Object.keys(one).sort(), ["call", "kind", "machine", "response"]);
  assert.equal(json.code, answer.agrees ? 0 : 1, "its exit code says whether the lists agree");
  assert.equal(text.code, json.code, "both forms have the same exit code");
  const other = answer.found.filter(({ kind }) => kind !== "same"), lines = about(text);
  assert.deepEqual(lines.map((line) => /\w+/.exec(line)![0]).sort(), other.map(({ kind }) => kind).sort(), "a line for each that isn't the same");
  for (const { kind, response, call, machine } of other) {
    assert.ok(lines.some((line) => line.trim().startsWith(kind) && line.includes(response ?? "no answer ID") && line.includes(call ?? "") && line.includes(machine ?? "")), `no line has it all: ${kind} ${response} ${call} ${machine}\n${text.out}`);
  }
  if (!answer.agrees) assert.doesNotMatch(text.out, /Both lists have the same/);
  return answer;
}
/** What was found, without the calls that are the same, as `kind answer call`, in no order. */
export const differing = ({ found }: Compared): string[] => found.filter(({ kind }) => kind !== "same").map(({ kind, response, call }) => `${kind} ${response} ${call}`).sort();
/** The lists must not pass for the same. `because` says what is in one of them only. */
export function differs(answer: Compared, because: string, expected: readonly string[]): void {
  assert.equal(answer.agrees, false, `it exits 0, and ${because}`);
  assert.deepEqual(differing(answer), [...expected].sort());
}
export function agree(answer: Compared): void {
  assert.deepEqual(differing(answer), []);
  assert.equal(answer.agrees, true, "the lists have the same calls");
}
