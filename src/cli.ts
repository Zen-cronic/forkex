#!/usr/bin/env node
// Asks Forkex's host service or its collector about a run, and runs the collector. `watch` asks Virtax instead.
import { createReadStream } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { ask, forward } from "./ask.ts";
import { compareList, isSaid, recordsIn, unregistered, type Found, type Kind } from "./core/compare-list.ts";
import type { Operation, Report } from "./core/ledger.ts";
import { atLeast, memoryOf, undoneIn, type AtLeast } from "./core/memory.ts";
import { cleanText, isSecret, without } from "./lineage/clean-text.ts";
import type { Followed } from "./lineage/virtax.ts";
import type { Origin } from "./lineage/watch.ts";
import { bearer } from "./service/token.ts";
import { Run } from "./virtax.ts";

const usage = `usage:
  forkex report RUN [--json]     says whether the run's count can be relied on: exits 0 for VERIFIED, 1 for UNVERIFIED
  forkex undone RUN [MACHINE] [--json]
                                 lists the calls undone in the run, or when MACHINE took another's place: exits 1 when
                                 it cannot be sure
  forkex undone RUN --at-least [--json]
                                 lists the calls that are certainly undone, also when a machine of the run crashed
  forkex traces RUN [--to URL]   prints the run's repaired spans as OTLP JSON, or sends them to a collector
  forkex compare RUN --with FILE [--json]
                                 sets the model provider's own list of stored calls, which is in FILE, beside the run's:
                                 exits 0 only if both have the same calls. Takes --service as report does
  forkex watch                   says of each machine made from now on which one it came from, as Virtax tells it, until
                                 it is stopped
  forkex watch --check RUN       the same, and when it is stopped it says whether the run's machines are as Virtax saw
                                 them: exits 0 only if each is, and no other copy of them was made. Run it on the
                                 cluster's own network, and start it before the run's first machine. Call it as
                                 node_modules/.bin/forkex: through npx its exit code is lost, and a SIGTERM too
  forkex collect --listen ADDRESS:PORT --database FILE
                                 runs the collector, which puts runs on several workers together
  forkex workers [--json]        lists the workers that the collector knows, with the time since each called: exits 1 when
                                 one has been silent for more than 10 s, or has not called since the collector started,
                                 or when there is none
report, undone, traces and watch --check take --service URL, or FORKEX_SERVICE, for Forkex's host service, or for its
collector when its token is in FORKEX_COLLECT_TOKEN. workers takes the collector's address and token in the same way, and
collect only the token. watch takes VIRTAX_API and VIRTAX_API_KEY. Any failure exits 2.`;

const token = process.env["FORKEX_COLLECT_TOKEN"];

/** On one line: a name may have line breaks, and whatever else a terminal acts on. Written as JSON escapes them. */
const oneLine = (text: string): string =>
  text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (char) => (char < " " ? JSON.stringify(char).slice(1, -1) : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`));

/** The longer one goes first, for the other may be a part of it. */
const secrets = ([[process.env["VIRTAX_API_KEY"] ?? "", "[key]"], [token ?? "", "[token]"]] as const)
  .filter(([secret]) => isSecret(secret)).sort(([one], [other]) => other.length - one.length);
const hidden = (text: string): string => secrets.reduce((left, [secret, name]) => left.replaceAll(secret, name), text);
/** For what `watch` and `compare` print: a machine, a run or a file can have any name. */
const shown = (text: string): string => oneLine(hidden(text));

function read() {
  try {
    const { values, positionals: [command, run, machine, ...more] } = parseArgs({
      allowPositionals: true, options: { json: { type: "boolean" }, "at-least": { type: "boolean" }, check: { type: "boolean" }, to: { type: "string" }, service: { type: "string" }, listen: { type: "string" }, database: { type: "string" }, with: { type: "string", multiple: true } },
    });
    if (values["at-least"] && (command !== "undone" || machine !== undefined)) return undefined;
    if (values.check && command !== "watch") return undefined;
    if (command === "compare" ? !values.with?.[0] || values.with.length > 1 : values.with !== undefined) return undefined;
    if (command === "collect") {
      const [, address, port] = /^(.+):(\d{1,5})$/.exec(values.listen ?? "") ?? [];
      if (!address || !port || !values.database || run !== undefined || (values.json ?? values.to ?? values.service) !== undefined) return undefined;
      return { collect: { address: address.replace(/^\[(.*)\]$/, "$1"), port: Number(port), database: values.database } };
    }
    if ((values.listen ?? values.database) !== undefined) return undefined;
    if (command === "workers") return run === undefined && values.to === undefined ? { ...values, command, collect: undefined } : undefined;
    const wrong = command === "report" || command === "undone" || command === "compare" ? values.to : command === "traces" ? values.json : command === "watch" && values.check ? values.json ?? values.to : true;
    if (!run || more.length > 0 || wrong !== undefined || machine === "" || (machine !== undefined && command !== "undone")) return undefined;
    return { ...values, command: command as "report" | "undone" | "traces" | "compare" | "watch", run, machine, collect: undefined };
  } catch {
    return undefined;
  }
}

/** How long `watch --check` goes on after the signal, how long it then waits for answers about machines, and what it takes at most in all, in ms. */
const longer = 2_000, longestAnswers = 10_000, longestEnd = 29_500;
/** Ends a watch that checks a run in steps, so that what was made just before the signal is still heard of. A second signal ends the process. */
function endingOf(stop: AbortController) {
  const following = new AbortController(), asking = new AbortController(), signalled = Promise.withResolvers<void>();
  let stands = false, isEnding = false;
  return {
    following: AbortSignal.any([stop.signal, following.signal]), asking: AbortSignal.any([stop.signal, asking.signal]),
    stands: (): void => { stands = true; },
    signal: (): void => {
      if (isEnding) process.exit(2);
      isEnding = true;
      if (!stands) return stop.abort();
      console.error("watching for 2 s more, then asking Virtax for what it told once more: a second signal ends it at once, without an answer");
      setTimeout(() => {
        console.error(`forkex watch had no answer after ${longestEnd / 1000} s`);
        process.exit(2);
      }, longestEnd).unref();
      signalled.resolve();
    },
    async isWhole(cluster: Followed): Promise<boolean | undefined> {
      await signalled.promise;
      await sleep(longer);
      const isWhole = await cluster.isWhole(() => following.abort());
      setTimeout(() => asking.abort(), longestAnswers).unref();
      return isWhole;
    },
  };
}

/** Says nothing of what was thrown: Virtax's errors, and those about the key itself, may repeat it. Given a run, it checks that too. */
async function watching(run?: Run): Promise<number> {
  const stop = new AbortController(), stopped = new Promise<undefined>((resolve) => stop.signal.addEventListener("abort", () => resolve(undefined)));
  const { VIRTAX_API: api, VIRTAX_API_KEY: key } = process.env;
  if (!key || !api) {
    console.error(`forkex watch needs ${[...(api ? [] : ["VIRTAX_API"]), ...(key ? [] : ["VIRTAX_API_KEY"])].join(" and ")} in its environment`);
    return 2;
  }
  const ending = run && endingOf(stop);
  for (const signal of ["SIGINT", "SIGTERM"] as const) ending ? process.on(signal, ending.signal) : process.once(signal, () => stop.abort());
  // Only this command needs the virtax package.
  const loaded = await Promise.all([import("./lineage/watch.ts"), import("./lineage/virtax.ts")]).catch(() => undefined);
  if (!loaded) {
    console.error("forkex watch needs the virtax package installed beside forkex");
    return 2;
  }
  const [{ watch, checked }, { connect }] = loaded;
  const unreachable = `forkex watch cannot reach Virtax at ${shown(api)}, the address in VIRTAX_API`;
  const reasons = {
    refused: "Virtax refused the key in VIRTAX_API_KEY",
    unreachable,
    inexact: "forkex watch cannot follow this cluster exactly: the numbers of its events are too large to tell apart",
  };
  let failure: string | undefined;
  const connecting = connect(key, {
    log: (line) => console.error(line),
    ...(ending ? { stands: ending.stands } : {}),
    over: (why) => {
      failure = reasons[why];
      stop.abort();
    },
  }).catch(() => undefined);
  // The package can't be told to give up a call that never ends, or an address that never answers, and that would keep this process.
  const leave = (): void => { setTimeout(() => process.exit(), 500).unref(); };
  const connection = await Promise.race([connecting, stopped]);
  if (!connection) {
    leave();
    if (stop.signal.aborted) return run ? 2 : 0;
    console.error(`${unreachable}. If the address is right, check VIRTAX_API_KEY, and that the virtax package is a 0.1 from 0.1.26 on`);
    return 2;
  }
  const { cluster } = connection, origins: Origin[] = [], isWhole = ending?.isWhole(cluster);
  await watch(cluster, (origin) => {
    if (run) origins.push(origin);
    const said = "unknown" in origin ? `unknown: ${origin.unknown}` : origin.from === null ? "made anew" : `came from ${origin.from} at ${origin.point}`;
    console.log(shown(`${origin.machine} ${said}`));
  }, ending ? { signal: ending.following, asking: ending.asking, takenOf: cluster.takenOf } : { signal: stop.signal });
  let code = failure === undefined ? 0 : 2;
  try {
    if (run && code === 0) code = stop.signal.aborted ? 2 : await said(checked(origins, await run.report(), await isWhole));
  } finally {
    await connection.close();
    leave();
  }
  if (failure !== undefined) console.error(failure);
  return code;
}

/** 0 only once it was printed that all is well. */
function said({ lines, isWell }: { lines: string[]; isWell: boolean }): Promise<number> {
  return new Promise((resolve) => void process.stdout.write(`${lines.map(shown).join("\n")}\n`, (error) => resolve(!error && isWell ? 0 : 1)));
}

/** Runs until it is stopped. All that it acknowledged is in the file by then. */
async function collect({ address, port, database }: { address: string; port: number; database: string }): Promise<number> {
  if (!token) throw new Error("forkex collect needs a token in the environment variable FORKEX_COLLECT_TOKEN, the same that the workers' services have");
  // Only this command needs a database.
  const [{ Collector }, { serveCollector }] = await Promise.all([import("./core/collector.ts"), import("./service/collect.ts")]);
  const collector = new Collector(database), server = serveCollector(collector, { token });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(port, address, resolve));
  console.log(`forkex collects on ${address}:${port}, into ${database}`);
  return 0;
}
const at = (heard: number | null): string => (heard === null ? "never" : new Date(heard).toISOString());
/** Which workers the run was on, and what of them is here. Those of a run that is UNVERIFIED may have more than anybody knows of. */
function workersOf({ verdict, workers = [], quiet = [] }: Report): string[] {
  const named = ({ worker, journal }: { worker: string | null; journal: string }): string => `${worker ?? "unknown worker"} (${journal.slice(0, 8)})`;
  // `has` stops at the first gap, so nobody can say how many entries are missing.
  const said = (isBehind: boolean): string => (isBehind ? "a part of its ledger is missing" : verdict === "VERIFIED" ? "all of its ledger is here" : "nothing of its ledger is known to be missing");
  return [
    ...workers.map(({ has, needs, heard, ...one }) => `  ${named(one)}: ${said(has < needs)}, last heard ${at(heard)}`),
    ...(quiet.length === 0 ? [] : [`  not heard since this run, and not seen in it: ${quiet.map((one) => `${named(one)}, last heard ${at(one.heard)}`).join("; ")}`]),
  ];
}

/** A longer name sticks out. The first column has no such limit: the run's own name is in each of its lines, so it makes none of them longer. */
const mostPadded = 60;
/** The undone calls, under the names of their columns. No lines for no calls. */
function columns(calls: string[][]): string[] {
  if (calls.length === 0) return [];
  const rows = [["Call", "Name", "Machine", "Its call no.", "ID of the answer"], ...calls], widths = rows[0]!.map((_, column) => Math.min(rows.reduce((most, row) => Math.max(most, row[column]!.length), 0), column === 0 ? Infinity : mostPadded));
  return rows.map((row) => `  ${row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ").trimEnd()}`);
}

const linesOf = (calls: readonly Operation[]): string[] => columns(calls.map(({ epoch, seq, name, machine, response }) => [`${epoch}#${seq}`, name, machine, String(seq), response ?? "no answer id"].map(oneLine)));
const listOf = (undone: readonly Operation[]): string[] => [`${undone.length} undone call${undone.length === 1 ? "" : "s"}`, ...linesOf(undone)];
/** Of an UNVERIFIED run. */
function certain({ undone, open }: Extract<AtLeast, { sure: true }>): string[] {
  const one = undone.length === 1, another = open.length === 1;
  return [
    "The run is UNVERIFIED, so this list may not be complete.",
    undone.length === 0 ? "No call is certainly undone." : `At least ${undone.length} ${one ? "call is" : "calls are"} undone: the provider answered ${one ? "it" : "them"}, and no machine in place remembers ${one ? "it" : "them"}.`, ...linesOf(undone),
    ...(open.length === 0 ? [] : [`${open.length} more ${another ? "call has" : "calls have"} no answer ID, and no machine in place remembers ${another ? "it" : "them"}. The provider may have answered ${another ? "it" : "them"}, so check there before you repeat ${another ? "it" : "them"}.`, ...linesOf(open)]),
  ];
}
/** The command as a shell takes it. A name that begins with a hyphen would be read as an option. */
function certainly(run: string): string {
  const name = /^[A-Za-z0-9._-]+$/.test(run) ? run : `'${run.replaceAll("'", "'\\''")}'`;
  return run.startsWith("-") ? `forkex undone --at-least -- ${name}` : `forkex undone ${name} --at-least`;
}

/** Of a file with the provider's list, in bytes. */
const mostListed = 64 * 2 ** 20;
/** Reads no further than that, whatever the file is. Its text has prompts and answers, so no error here tells any of it. */
async function listIn(file: string, run: string): Promise<ReturnType<typeof recordsIn>> {
  const parts: Buffer[] = [], name = shown(file);
  try {
    for await (const part of createReadStream(file, { end: mostListed })) parts.push(part as Buffer);
  } catch (error) {
    throw new Error(`${name} cannot be read: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
  }
  const bytes = Buffer.concat(parts);
  if (bytes.length > mostListed) throw new Error(`${name} is longer than 64 MiB`);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${name} is not UTF-8`);
  }
  try {
    return recordsIn(text, run);
  } catch (error) {
    throw new Error(`${name}: ${(error as Error).message}`);
  }
}
const meanings: Record<Exclude<Kind, "same">, string> = {
  twice: "Forkex has another answer ID for this call. The provider answered it more than once, for instance because the SDK sent it again.",
  unreported: "The provider answered this call, and nobody told Forkex.",
  outside: "Forkex doesn't know this call.",
  unlisted: "The provider's list doesn't have this call. It wasn't stored, or isn't in the list yet.",
  open: "Nobody said what came of this call, and the provider's list has nothing of it either.",
};
async function compare(run: Run, { run: name, with: [file] = [], json }: { run: string; with?: string[]; json?: boolean }): Promise<number> {
  const { records, complete } = await listIn(file!, name), report = await run.report(), answer = compareList(report, records, complete), lacking = unregistered(report);
  const counted = (count: number): string => `${count} ${count === 1 ? "call" : "calls"}`, { found } = answer;
  const other = found.filter((one): one is Found & { kind: keyof typeof meanings } => one.kind !== "same");
  const lines = [
    `${answer.run}: ${answer.verdict}, ${counted(answer.calls)}. The provider's list has ${answer.records}.`,
    ...other.map(({ kind, response, call, machine }) => `  ${[`${kind}: ${response ?? "no answer ID"}`, ...(call === null ? [] : [call]), ...(machine === null ? [] : [machine])].join(", ")}. ${meanings[kind]}`),
    ...(complete ? [] : ["The provider's list isn't complete, so calls may be missing in it."]), ...(records.length > 0 ? [] : ["The provider's list is empty."]),
    ...(isSaid("more", report) ? ["The report is shortened, so calls may be missing in it."] : []),
    ...(isSaid("unheard", report) ? ["A worker hasn't told everything yet, so calls may be missing in Forkex's list."] : []),
    ...(lacking === undefined ? [] : [`Forkex couldn't register ${lacking}, so calls may be missing in its list.`]),
    ...(answer.agrees ? [`Both lists have the same ${counted(answer.records)}.`] : other.length > 0 ? [`${other.length} of ${found.length} differ, see above.`] : []),
  ];
  console.log(json ? JSON.stringify(answer, (_, value: unknown) => (typeof value === "string" ? hidden(value) : value), 1) : lines.map(shown).join("\n"));
  return answer.agrees ? 0 : 1;
}

/** Longer than this, and a worker is silent, in ms. Each calls about every 2 s. */
const mostSilent = 10_000;
/** `started` is when the collector did, and is there only when the worker has not called since. */
interface Known { journal: string; worker: string; heard: number; started?: number }
async function workers(url: string, asJson: boolean): Promise<number> {
  const asked = `${url.replace(/\/+$/, "")}/forkex/workers`, text = await ask(fetch, asked, { headers: bearer(token!) });
  let answer: { now: number; workers: Known[] };
  try {
    answer = JSON.parse(text) as typeof answer;
  } catch {
    // The parser's own error has a part of the text in it, and that can be a part of the token.
    throw new Error(`${asked} did not answer in JSON`);
  }
  const since = (then: number): string => `${((answer.now - then) / 1000).toFixed(1)} s`, isSilent = ({ heard, started }: Known): boolean => started !== undefined || answer.now - heard > mostSilent;
  const lines = answer.workers.map((one) => `${one.worker} (${one.journal.slice(0, 8)}): ${!isSilent(one) ? `heard ${since(one.heard)} ago` : `silent for ${since(one.heard)}${one.started === undefined ? "" : `, and has not called since the collector started ${since(one.started)} ago`}`}`);
  console.log(asJson ? JSON.stringify(answer, null, 1) : lines.length === 0 ? "no worker has called since the collector was started" : lines.map(oneLine).join("\n"));
  return lines.length === 0 || answer.workers.some(isSilent) ? 1 : 0;
}

async function main(): Promise<number> {
  if (process.argv[2] === "watch" && process.argv.length === 3) return watching();
  const asked = read();
  if (!asked) {
    console.error(usage);
    return 2;
  }
  if (asked.collect) return collect(asked.collect);
  const service = asked.service ?? process.env["FORKEX_SERVICE"];
  if (token && !service) throw new Error("FORKEX_COLLECT_TOKEN is set, so give the collector's address with --service or FORKEX_SERVICE");
  if (asked.command === "workers") {
    if (!token) throw new Error("forkex workers asks the collector, and needs its token in FORKEX_COLLECT_TOKEN and its address with --service or in FORKEX_SERVICE");
    return workers(service!, asked.json ?? false);
  }
  // Only a fork needs the Virtax client.
  const run = new Run({} as ConstructorParameters<typeof Run>[0], { run: asked.run, ...(token ? { collect: { url: service!, token } } : service ? { service } : {}) });
  if (asked.command === "watch") {
    process.exitCode = 1;
    // Nobody may read on. That is no reason to break off, and `said` hears of it too.
    process.stdout.on("error", () => {});
    return watching(run);
  }
  if (asked.command === "compare") return compare(run, asked);
  if (asked.command === "report") {
    const report = await run.report();
    const { verdict, count, problems } = report;
    console.log(asked.json ? JSON.stringify(report, null, 1) : [`${verdict}: ${count} ${count === 1 ? "call" : "calls"}${report.until ? `, up to ${new Date(report.until).toISOString().slice(11, 19)} UTC` : ""}`, ...problems.map(({ kind, detail }) => `  ${kind}: ${detail}`), ...workersOf(report)].map(oneLine).join("\n"));
    return verdict === "VERIFIED" ? 0 : 1;
  }
  if (asked.command === "undone") {
    // One report for all of it, so that the list is of the verdict that is said with it.
    const report = await run.report(), isVerified = report.verdict === "VERIFIED";
    const least = asked["at-least"] ? atLeast(report) : undefined, answer = least ?? (asked.machine === undefined ? undoneIn(report) : memoryOf(report, asked.machine));
    const lines = (): string[] => {
      if (least?.sure && !isVerified) return certain(least);
      if (answer.sure) return answer.undone === null ? [`${asked.machine} replaced no machine`] : listOf(answer.undone);
      // Of a VERIFIED run `atLeast` is not sure either, and for the same reason.
      const isKnown = asked.machine === undefined && !least && !isVerified && atLeast(report).sure;
      return [`not sure: ${answer.why}`, ...(isKnown ? [`${certainly(asked.run)} lists those that are certain`] : [])];
    };
    console.log(asked.json ? JSON.stringify(answer, null, 1) : lines().map(oneLine).join("\n"));
    return answer.sure ? 0 : 1;
  }
  const traces = await run.traces();
  if (asked.to === undefined) console.log(JSON.stringify(traces));
  else {
    await forward(fetch, traces, asked.to);
    const sent = traces.resourceSpans.flatMap(({ scopeSpans }) => scopeSpans.flatMap(({ spans }) => spans)).length;
    console.log(`${sent} span(s) sent to ${asked.to}`);
  }
  return 0;
}

// Set rather than exited with, so that all of a long answer is written.
process.exitCode = await main().catch((error: unknown) => {
  console.error(oneLine(without(cleanText(error), new Map(secrets))).replace(/^Error: /, ""));
  return 2;
});
