// Checks a recorded run against the provider's receipts, offline.
// Forkex's side is worked out first, from its own evidence alone. The receipts are read last.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { memoryOf, undoneIn } from "./core/memory.ts";
import { markUndone, repair, toOtlp, type Lineage } from "./core/repair.ts";
import type { Delivery, OtlpSpan, OtlpTraces } from "./core/otlp.ts";
import type { Operation, Report } from "./core/ledger.ts";
import { isSeveral, saidOf, undoneOf, wrongSeveral } from "./live/check.ts";
import { broken } from "./live/seal.ts";

const json = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const responseIds = (span: OtlpSpan): string[] =>
  (span.attributes ?? []).flatMap(({ key, value }) => (key === "gen_ai.response.id" && typeof value["stringValue"] === "string" ? [value["stringValue"]] : []));
/** Whether each is an id of its own. A receipt written only in part has none. */
const distinct = (ids: readonly unknown[]): boolean => ids.every((id) => typeof id === "string" && id !== "") && new Set(ids).size === ids.length;
/** A model call, by its name, by what a library says it is, or by its answer. */
const isCall = (span: OtlpSpan): boolean => span.name === "chat" || responseIds(span).length > 0
  || (span.attributes ?? []).some(({ key, value }) => key === "gen_ai.operation.name" && value["stringValue"] === "chat");
/** The agents without Forkex and those with it. The second of each is built on the OpenAI SDK, and judged as the first. */
const stock: ReadonlySet<string> = new Set(["stock", "openai"]), tallied: ReadonlySet<string> = new Set(["forkex", "openai-forkex"]);
/** The scope that writes the agent's model call spans: a library's, or its own. */
const writerOf = (agent: string): string => (agent === "openai" || agent === "openai-forkex" ? "@opentelemetry/instrumentation-openai" : "coding-agent");
const nameOf = (scope: unknown): unknown => (scope as { name?: unknown } | null | undefined)?.name;
/** Whether the live runner would give this name to a run of the agent. The checkpoint tells "openai" from "openai-forkex". */
const isNamedFor = (run: unknown, agent: string): boolean => typeof run === "string" && ["before", "between", "open", "inflight", "after"].some((checkpoint) => run.startsWith(`${agent}-${checkpoint}-`));
/** What `a` has beyond `b`. Each item of `b` stands for one of `a`, so a duplicate is left over. */
function beyond(a: readonly (string | null)[], b: readonly (string | null)[]): (string | null)[] {
  const rest = [...b];
  return a.filter((item) => {
    const at = rest.indexOf(item);
    if (at >= 0) rest.splice(at, 1);
    return at < 0;
  });
}
const same = (a: readonly (string | null)[], b: readonly (string | null)[]): boolean => a.length === b.length && beyond(a, b).length === 0;

/** What shows that a machine that woke is the process that went to sleep. */
interface Awake { answers?: unknown; marker?: unknown; startedAt?: unknown; counter?: unknown }
/** What each case with a rollback, or with a sleep, must show. `undone` is null where nobody can know. */
const cases = {
  once: { said: "rolled back once", machines: 2, receipts: 3, verdict: "VERIFIED", undone: 1 },
  twice: { said: "rolled back twice", machines: 3, receipts: 4, verdict: "VERIFIED", undone: 2 },
  killed: { said: "killed, rolled back", machines: 2, receipts: 3, verdict: "UNVERIFIED", undone: null },
  sleep: { said: "slept and woken", machines: 1, receipts: 2, verdict: "VERIFIED", undone: 0 },
} as const;
type Case = keyof typeof cases;
const undoneMark = "forkex.undone";
/** The last machine remembers the call before the point, or the sleep, and its own. */
const remembers = 2;

export interface Checked {
  /** Whether there is a ledger, a list of undone calls, or something in the deliveries that only Forkex writes. */
  hasForkex: boolean;
  /** Model call spans that were delivered and are not written by whoever writes this agent's. */
  misattributed: number;
  run: string; agent: string; checkpoint: string; machines: number; flush: boolean; nested: boolean;
  /** What was killed under way, if anything was. */
  kill: string | null;
  /** Whether the machines that never said they were done are the ones the kill took: the last fork, or none. */
  killTook: boolean;
  /** Receipts, and operations of machines that lived on, which the kill does not explain. */
  unexplained: number;
  /** Machines that did not live to say they were done. */
  died: number;
  /** Whether the one call made before the capture has a receipt, a repaired span and an operation, each with its answer. */
  plan: boolean;
  /** Answers in the ledger that no receipt has. */
  ledgerInvented: number;
  /** `answers` is the distinct answer ids delivered: what counting them, without Forkex, would give. */
  delivered: number; ids: number; answers: number; repaired: number; ledger: number | null; ledgerVerdict: string | null; receipts: number;
  /** Whether the answer ids match the receipts one by one, not only in number. */
  repairMatches: boolean; ledgerMatches: boolean | null;
  /** Repaired calls without an answer id, those whose answer no receipt has, and receipts no repaired call answers to. */
  unanswered: number; /** Calls with more than one answer. */ crowded: number; invented: number; missing: number;
  /** Machines that recorded a lost export. */
  lost: number;
  /** Whether every operation is ok, every epoch closed and no problem listed. */
  ledgerSettled: boolean | null;
  /** Whether the ledger's count is that of its operations, each with an answer of its own or none, and not beyond the receipts. */
  ledgerCounts: boolean | null;
  /** How many problems the ledger lists. */
  ledgerProblems: number;
  /** Whether every receipt is whole and has an id no other has. */
  receiptsWhole: boolean;
  /** Whether traces.json is what repairing the deliveries gives, with the calls marked that the report shows to be undone. */
  tracesMatch: boolean;
  /** The case of a run with a rollback or a sleep. */
  rollback: Case | "unknown" | null;
  /** Whether anything but the manifest's own word tells of a rollback or a sleep. */
  hasRollback: boolean;
  /** Whether the machines are those of the case: which came from which, which took whose place, who was done, by the manifest and the report. */
  castMatches: boolean;
  /** Whether the first machine was read again after a sleep, with the marker and start it had before and a counter that did not go back. */
  woke: boolean;
  /** Whether the marks in traces.json are one, true, on each span of an undone call, and none anywhere else. */
  marksMatch: boolean;
  /** Whether every state of a machine that tells its answers has them in the order of the receipts. */
  ordered: boolean;
  /** Whether the first machine was last seen in its second call, and the ledger has it as the second of the machine's own epoch, claimed and never settled. */
  struckInCall: boolean;
  /** Whether each machine that was done delivered its root span, and those of its calls after the point, itself. */
  ownSpans: boolean;
  /** How many answers the last machine itself says it remembers, when it does say so. */
  remembered: number | null;
  /** Machines that say they remember other answers than the ledger's report gives them, or answers no receipt has. */
  misremembered: number;
  /** Undone calls by the report, or null where it is not sure. */
  undone: number | null;
  /** Whether those are the receipts that no standing machine says it remembers. */
  undoneMatches: boolean;
  /** Whether undone.json is what the report gives. Null without the file. */
  undoneRecorded: boolean | null;
  /** Calls a machine that was done remembers, without a repaired span or without a settled operation. */
  unkept: number;
  /** Whether a problem names the first machine or what it did. */
  blamed: boolean;
  /** The case of a run over several workers, and what its own evidence lacks. */
  several: string | null; severalFault: string | null;
  /** Receipts without a repaired span that a machine's loss of power explains: its own calls, which it had not sent. */
  forgotten: number;
  problems: string[];
}

export function verify(directory: string): Checked {
  const manifest = json<{ run: string; agent: string; checkpoint: string; flush: boolean; kill?: { what: unknown; after: unknown } | null; rollback?: unknown; workers?: { what?: unknown }; files?: unknown; machines: { id: string; from: string | null; replaces?: string | null; waiting?: Awake; woken?: Awake; again?: unknown; last?: { phase?: unknown; answers?: unknown }; done?: { phase?: unknown; lost?: string; answers?: unknown } }[] }>(join(directory, "manifest.json"));
  const several = manifest.workers !== undefined ? String(manifest.workers.what) : isSeveral(directory) ? "unknown" : null;
  // Before anything is read out of the other files.
  const unlike = several === null ? undefined : broken(directory, manifest.files);
  if (unlike !== undefined) throw new Error(unlike);
  const deliveries = json<Delivery[]>(join(directory, "deliveries.json"));
  const report = existsSync(join(directory, "ledger.json")) ? json<Report>(join(directory, "ledger.json")) : null;
  const parents = new Set(manifest.machines.map(({ from }) => from).filter(Boolean));
  // Nobody declares a stock run's machines to the service, so it repaired those without a lineage.
  const lineage: Lineage = new Map(stock.has(manifest.agent) ? [] : manifest.machines.flatMap(({ id, from }) => (from ? [[id, from] as const] : [])));

  const raw = deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans))).filter(isCall);
  const repaired = repair(deliveries, lineage);
  const undone = report ? undoneIn(report) : null, undoneAnswers = undone?.sure ? undone.undone.flatMap(({ response }) => response ?? []) : [];
  const marked = markUndone(repaired, new Set(undoneAnswers));
  const tracesMatch = isDeepStrictEqual(json(join(directory, "traces.json")), toOtlp(marked));
  // Looked for in the traces themselves: a mark that some delivery brought along would pass the comparison above.
  const traces = json<OtlpTraces>(join(directory, "traces.json")), marksIn = (value: unknown): number => JSON.stringify(value).split(`"key":${JSON.stringify(undoneMark)}`).length - 1;
  const due = traces.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)).filter((span) => responseIds(span).some((id) => undoneAnswers.includes(id)));
  const marksMatch = marksIn(traces) === due.length && due.every(({ attributes }) => isDeepStrictEqual(attributes!.filter(({ key }) => key === undoneMark).map(({ value }) => value), [{ boolValue: true }]));
  const calls = repaired.spans.map(({ span }) => span).filter(isCall);
  const answers = calls.flatMap(responseIds);

  const { rollback } = manifest, first = manifest.machines[0];
  const told = manifest.machines.filter(({ done }) => done?.phase === "done" && done.answers !== undefined).map(({ id, done }) => ({ id, answers: Array.isArray(done!.answers) ? done!.answers as (string | null)[] : [null] }));
  const memories = new Map(report ? manifest.machines.map(({ id }) => [id, memoryOf(report, id)]) : []);
  const undonePath = join(directory, "undone.json");
  const undoneRecorded = existsSync(undonePath) ? isDeepStrictEqual(json(undonePath), JSON.parse(JSON.stringify({ undone, memory: Object.fromEntries(memories) }))) : null;
  // Each replacement comes from the first machine and takes the place of the one before it.
  const castMatches = manifest.machines.every(({ id, from, replaces, done }, index) =>
    from === (index === 0 ? null : first!.id) && replaces === (index === 0 ? null : manifest.machines[index - 1]!.id)
    && (rollback === "killed" && index === 0 ? done?.phase !== "done" : told.some((one) => one.id === id)))
    && isDeepStrictEqual(report?.machines, manifest.machines.map(({ id, from, replaces }) => ({ machine: id, from, replaces })));

  const { waiting: asleep, woken } = first ?? {};
  const woke = typeof woken?.marker === "string" && woken.marker !== "" && woken.marker === asleep?.marker && typeof woken.startedAt === "number" && woken.startedAt === asleep.startedAt
    && typeof woken.counter === "number" && typeof asleep.counter === "number" && woken.counter >= asleep.counter;

  const served = readFileSync(join(directory, "receipts.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { id: string; asked?: { task?: unknown } });
  const receipts = served.map(({ id }) => id), plans = served.filter(({ asked }) => asked?.task === "plan");
  const crowded = calls.filter((span) => responseIds(span).length > 1).length;
  const unanswered = calls.filter((span) => responseIds(span).length === 0).length, invented = beyond(answers, receipts).length, missing = beyond(receipts, answers).length;
  const replaced = new Set(manifest.machines.map(({ replaces }) => replaces)), kept = told.filter(({ id }) => !replaced.has(id)).flatMap((one) => one.answers);
  const misremembered = told.filter(({ id, answers: its }) => {
    const memory = memories.get(id);
    // An UNVERIFIED run says nothing of what a machine remembers, so there is only the receipts to hold it to.
    if (report?.verdict !== "VERIFIED") return !distinct(its) || beyond(its, receipts).length > 0;
    return !memory?.sure || !same(memory.remembered.map(({ response }) => response), its);
  }).length;
  const ordered = manifest.machines.flatMap(({ waiting, woken, last, done }) => [waiting, woken, last, done]).every((state) => state?.answers === undefined
    || (Array.isArray(state.answers) && state.answers.map((id) => receipts.indexOf(id)).every((at, index, all) => at > (all[index - 1] ?? -1))));
  const before = plans.length === 1 ? plans[0]!.id : undefined, epoch = report?.epochs.find(({ machine }) => machine === first?.id)?.id;
  const its = (seq: number): Operation | undefined => report?.operations.find((one) => one.epoch === epoch && one.machine === first?.id && one.seq === seq);
  const struckInCall = before !== undefined && first?.last?.phase === "running" && isDeepStrictEqual(first.last.answers, [before])
    && its(1)?.outcome === "ok" && its(1)?.response === before && its(2)?.outcome === null && its(2)?.response === null;
  const from = Map.groupBy(deliveries, ({ machine }) => machine);
  const ownSpans = told.every(({ id, answers: all }) => {
    const sent = (from.get(id) ?? []).flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)));
    // The root is the agent's own, in the trace that has its calls.
    return sent.some(({ name, traceId, parentSpanId }) => name === "invoke_agent" && !parentSpanId
      && all.every((answer) => answer === before || sent.some((span) => span.traceId === traceId && responseIds(span).includes(answer ?? ""))));
  });
  const kill = manifest.kill, isKill = (kill?.what === "fork" || kill?.what === "service") && Number.isInteger(kill.after) && (kill.after as number) >= 0;
  const died = manifest.machines.filter(({ done }) => typeof done !== "object" || done === null), last = manifest.machines.at(-1);
  // A fork that was killed leaves one call unaccounted for: its own. The machines that lived on account for all the others.
  const machineOf = new Map(report?.epochs.map(({ id, machine }) => [id, machine]));
  const lived = report?.operations.filter(({ epoch, machine }) => machineOf.get(epoch) !== machine || machine !== last?.id) ?? [];
  const settled = lived.flatMap(({ epoch, machine, outcome, response }) => (machineOf.get(epoch) === machine && outcome === "ok" && answers.includes(response ?? "") ? [response] : []));
  const accounted = new Set(report?.operations.flatMap(({ epoch, machine, outcome, response }) => (machineOf.get(epoch) === machine && outcome === "ok" && answers.includes(response ?? "") ? [response] : [])));
  // A service that was killed loses the last export of a machine that says so. That export has the root span, which ends
  // last, and it accounts for one call: the last one of the machine's own epoch. When the ledger was out of reach too, it
  // never had that call. Then the ledger has to say that the machine's epoch missed one, and the machine which it was.
  const rooted = new Set(deliveries.filter(({ otlp }) => otlp.resourceSpans.some((r) => r.scopeSpans.some((each) => each.spans.some(({ parentSpanId }) => !parentSpanId)))).map(({ machine }) => machine));
  const cutOff = new Set(manifest.machines.filter(({ id, done }) => typeof done?.lost === "string" && done.lost !== "" && !rooted.has(id)).map(({ id }) => id));
  const isLast = (one: Operation): boolean => report!.operations.every(({ epoch, seq }) => epoch !== one.epoch || seq <= one.seq);
  const missedBy = new Set(report?.epochs.filter((epoch) => report.problems.some(({ kind, detail }) => kind === "missed" && detail.includes(epoch.id))).map(({ machine }) => machine));
  const strays = beyond(receipts, answers).filter((id) => {
    const operation = report?.operations.find(({ response }) => response === id);
    if (operation) return machineOf.get(operation.epoch) !== operation.machine || !isLast(operation) || !cutOff.delete(operation.machine);
    const its = told.find((one) => one.answers.at(-1) === id)?.id;
    return report?.verdict !== "UNVERIFIED" || its === undefined || !missedBy.has(its) || !cutOff.delete(its);
  }).length;
  // Its program began anew, so whatever it had not sent by then is gone with its memory.
  const anew = new Set(several === "cut" ? manifest.machines.filter(({ again }) => again).map(({ id }) => id) : []);
  const forgotten = beyond(receipts, answers).filter((id) => {
    const operation = report?.operations.find(({ response }) => response === id);
    return operation ? anew.has(operation.machine) : report?.operations.some(({ machine, outcome }) => anew.has(machine) && outcome === null);
  }).length;
  const unexplained = kill?.what === "fork" ? lived.length - settled.length + Math.max(0, beyond(receipts, settled).length - 1) : strays;
  return {
    hasForkex: existsSync(join(directory, "ledger.json")) || existsSync(undonePath) || JSON.stringify(deliveries).includes('"key":"forkex.'),
    misattributed: deliveries.flatMap(({ otlp }) => otlp.resourceSpans.flatMap((r) => r.scopeSpans.filter(({ scope }) => nameOf(scope) !== writerOf(manifest.agent)).flatMap((s) => s.spans))).filter(isCall).length,
    run: manifest.run, agent: manifest.agent, checkpoint: manifest.checkpoint, machines: manifest.machines.length, flush: manifest.flush, nested: parents.size > 1,
    kill: kill === undefined ? null : isKill ? `${kill.what} killed at ${kill.after} ms` : "a kill that is not one",
    killTook: kill?.what === "fork" ? died.length === 1 && died[0] === last && Boolean(last?.from) : died.length === 0,
    unexplained,
    plan: plans.length === 1 && plans.every(({ id }) => answers.includes(id) && report?.operations.some(({ outcome, response }) => outcome === "ok" && response === id)),
    died: died.length,
    ledgerInvented: beyond(report?.operations.flatMap(({ response }) => response ?? []) ?? [], receipts).length,
    delivered: raw.length, ids: new Set(raw.map((span) => `${span.traceId}/${span.spanId}`)).size, answers: new Set(raw.flatMap(responseIds)).size, repaired: calls.length,
    ledger: report?.count ?? null, ledgerVerdict: report?.verdict ?? null, receipts: receipts.length,
    repairMatches: unanswered + crowded + invented + missing === 0 && distinct(receipts),
    ledgerMatches: report ? report.count === report.operations.length && report.count === receipts.length && distinct(report.operations.map(({ response }) => response)) && beyond(report.operations.map(({ response }) => response), receipts).length === 0 : null,
    unanswered, crowded, invented, missing, lost: manifest.machines.filter(({ done }) => done?.lost).length,
    ledgerSettled: report ? report.problems.length === 0 && report.operations.every(({ outcome }) => outcome === "ok") && report.epochs.every(({ closed }) => closed === 1) : null,
    ledgerCounts: report ? report.count === report.operations.length && report.count <= receipts.length && distinct(report.operations.flatMap(({ response }) => response ?? [])) : null,
    ledgerProblems: report?.problems.length ?? 0,
    receiptsWhole: distinct(receipts),
    tracesMatch,
    rollback: rollback === undefined ? null : typeof rollback === "string" && Object.hasOwn(cases, rollback) ? rollback as Case : "unknown",
    hasRollback: existsSync(undonePath) || manifest.run.includes("-rollback-") || manifest.machines.some(({ replaces, woken, last }) => (replaces ?? null) !== null || woken !== undefined || last !== undefined),
    marksMatch, ordered, struckInCall, ownSpans,
    castMatches, woke, misremembered, undoneRecorded,
    remembered: told.find(({ id }) => id === last?.id)?.answers.length ?? null,
    undone: undone?.sure ? undone.undone.length : null,
    undoneMatches: undone?.sure === true && same(undoneAnswers, beyond(receipts, kept)),
    unkept: new Set(told.flatMap((one) => one.answers).filter((id) => !accounted.has(id))).size,
    blamed: report?.problems.some(({ detail }) => first !== undefined && [first.id, ...report.epochs.filter(({ machine }) => machine === first.id).map(({ id }) => id)].some((name) => detail.includes(name))) ?? false,
    several, severalFault: several === null ? null : wrongSeveral(directory) ?? null, forgotten,
    problems: [
      ...manifest.machines.flatMap(({ id, done }) => (done?.lost ? [`export lost in ${id}: ${done.lost}`] : [])),
      ...(report?.problems.map(({ kind, detail }) => `${kind}: ${detail}`) ?? []),
    ],
  };
}

const pointOf = (r: Checked): string => r.several !== null ? saidOf(r.several) : `${r.checkpoint}${r.flush ? " + flush" : r.nested ? ", fork of a fork" : ""}${r.kill ? `, ${r.kill}` : ""}${r.rollback === null ? "" : r.rollback === "unknown" ? ", a rollback that is not one" : `, ${cases[r.rollback].said}`}`;
/** Runs recorded before there were lists of undone calls are shown as they were. */
const showsUndone = (rows: readonly Checked[]): boolean => rows.some(({ undone, rollback }) => undone !== null || rollback !== null);

export function table(rows: readonly Checked[]): string {
  const more = showsUndone(rows);
  const yes = (value: boolean | null): string => (value === null ? "" : value ? "match" : "NO MATCH");
  /** A worker's lost power takes an answer with it, so the ids can't match. That is said, unless something else is wrong too. */
  const isCut = (r: Checked): boolean => r.several === "cut" && wrong(r) === undefined;
  return [
    "| Agent | Point saved | Machines | Spans delivered | Distinct ids | Distinct answers | Repaired | Ledger | Provider receipts | Repaired vs receipts | Ledger vs receipts | Ledger verdict |" + (more ? " Undone |" : ""),
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---|---|---|" + (more ? "---:|" : ""),
    ...rows.map((r) => `| ${r.agent} | ${pointOf(r)} | ${r.machines} | ${r.delivered} | ${r.ids} | ${r.answers} | ${r.repaired} | ${r.ledger ?? ""} | ${r.receipts} | ${isCut(r) && r.missing > 0 ? `${r.repaired} of ${r.receipts}, ${r.missing} lost with the worker's power` : yes(r.repairMatches)} | ${isCut(r) ? `${r.ledger} of ${r.receipts}, one answer lost` : yes(r.ledgerMatches)} | ${r.ledgerVerdict ?? ""} |${more ? ` ${r.undone ?? ""} |` : ""}`),
  ].join("\n");
}

/** The table for a terminal: plain columns, and no more than 100 of them. */
export function brief(rows: readonly Checked[]): string {
  const more = showsUndone(rows);
  const cells = [
    ["Agent", "Point saved", "Machines", "Spans", "IDs", "Receipts", "Ledger", "Verdict", ...(more ? ["Undone"] : [])],
    ...rows.map((r) => [r.agent, pointOf(r), r.machines, r.delivered, r.ids, r.receipts, r.ledger ?? "", r.ledgerVerdict ?? "", ...(more ? [r.undone ?? ""] : [])].map(String)),
  ];
  const widths = cells[0]!.map((_, column) => Math.max(...cells.map((row) => row[column]!.length)));
  const isNumber = (column: number): boolean => column >= 2 && column !== 7;
  // A long name beside the extra column would not fit otherwise.
  const gap = widths.reduce((sum, width) => sum + width + 2, -2) > 100 ? " " : "  ";
  return cells.map((row) => row.map((cell, column) => (isNumber(column) ? cell.padStart(widths[column]!) : cell.padEnd(widths[column]!))).join(gap).trimEnd()).join("\n");
}

/** What is wrong with a run that has a rollback or a sleep. All but the killed one must also pass as a plain run does. */
function wrongRollback(r: Checked): string | undefined {
  if (r.rollback === null || r.rollback === "unknown") return "the record of the rollback is not one";
  const want = cases[r.rollback];
  if (!tallied.has(r.agent) || r.checkpoint !== "between" || r.flush || r.kill !== null) return "only a plain run of an agent with Forkex, with its point saved between its calls, has a rollback";
  if (r.machines !== want.machines || !r.castMatches) return "the machines are not those of its rollback, or one does not say what it remembers";
  if (r.rollback === "sleep" && !r.woke) return "no state after the sleep shows the same process, going on from where it was";
  if (r.receipts !== want.receipts) return `there are ${r.receipts} receipts, and ${want.receipts} were due`;
  if (r.ledgerVerdict !== want.verdict) return `the verdict is ${r.ledgerVerdict}, and ${want.verdict} was due`;
  if (r.remembered !== remembers) return `the last machine remembers ${r.remembered} call(s), and ${remembers} were due`;
  if (r.undone !== want.undone) return `${r.undone ?? "no list of"} call(s) are undone, and ${want.undone ?? "no list"} was due`;
  if (r.undoneRecorded === null) return "there is no undone.json";
  if (!r.ownSpans) return "a machine did not deliver its own root span, or the span of a call it made after the point";
  if (r.rollback !== "killed") return r.undoneMatches ? undefined : "the undone calls are not the receipts that no standing machine remembers";
  if (!r.struckInCall) return "the first machine was not stopped in its second call, or nothing shows that it was";
  // Only the call that the first machine was stopped in may lack a span and an answer in the ledger.
  if (r.ledgerInvented + r.invented > 0) return "the ledger or a repaired span has an answer beyond the receipts";
  if (r.unanswered > 0) return `${r.unanswered} repaired span(s) have no answer`;
  if (r.unkept > 0) return `${r.unkept} call(s) that a standing machine remembers have no repaired span or no end in the ledger`;
  if (!r.ledgerCounts) return "the ledger's count is not that of its calls, or is beyond the receipts";
  return r.blamed ? undefined : "the verdict is UNVERIFIED, and no problem names the machine that was stopped";
}

/** What is wrong with a run over several workers, in its own evidence and in the repaired calls. */
function wrongWorkers(r: Checked): string | undefined {
  if (r.severalFault !== null) return r.severalFault;
  if (r.agent !== "forkex" || r.flush || r.kill !== null || r.rollback !== null) return "only a plain run of the agent with Forkex goes over several workers";
  const due = undoneOf(r.several!);
  if (r.undone !== due) return `${r.undone ?? "no list of"} call(s) are undone, and ${due ?? "no list"} was due`;
  if (due !== null && !r.undoneMatches) return "the undone calls are not the receipts that no standing machine remembers";
  if (r.invented > 0) return `${r.invented} repaired span(s) carry an answer beyond the receipts`;
  if (r.unanswered > 0) return `${r.unanswered} repaired span(s) have no answer`;
  return r.missing > r.forgotten ? `${r.missing} receipt(s) have no repaired span, and ${r.forgotten} could be excused` : undefined;
}

/** What each capture position must show. An UNVERIFIED run is right only where nothing could be known. */
export function wrong(r: Checked): string | undefined {
  if (!stock.has(r.agent) && !tallied.has(r.agent)) return `there is no agent called ${r.agent}`;
  if (!isNamedFor(r.run, r.agent)) return `the name of the run, ${r.run}, is not one of a run of ${r.agent}`;
  if (stock.has(r.agent) && r.hasForkex) return `${r.agent} runs without Forkex, and the evidence has something that only Forkex writes`;
  if (r.misattributed > 0) return `${r.misattributed} model call span(s) are not written by ${writerOf(r.agent)}`;
  if (r.receipts === 0) return "there are no receipts";
  if (!r.receiptsWhole) return "a receipt has no id, or two have the same";
  if (r.crowded > 0) return `${r.crowded} repaired span(s) carry more than one answer`;
  if (r.repaired === 0) return "there are no repaired calls";
  if (!r.tracesMatch) return "traces.json is not what repairing the deliveries and marking the undone calls gives";
  if (!r.marksMatch) return "the marks in traces.json are not one on each span of an undone call";
  if (r.misremembered > 0) return `${r.misremembered} machine(s) remember other answers than the evidence gives them`;
  if (!r.ordered) return "a machine has its answers in another order than the receipts";
  if (r.undoneRecorded === false) return "undone.json is not what the recorded report gives";
  if (r.several !== null) return wrongWorkers(r);
  if (r.rollback !== null) {
    const fault = wrongRollback(r);
    if (fault !== undefined || r.rollback === "killed") return fault;
  } else if (r.hasRollback) return "the evidence tells of a rollback or a sleep, and the manifest does not say which";
  const forkedInFlight = r.checkpoint === "inflight" && r.machines > 1;
  if (r.kill !== null) {
    if (!/^(fork|service) killed at \d+ ms$/.test(r.kill)) return "the record of the kill is not one";
    // Which calls the ledger can vouch for after a kill cannot be foretold. Which spans may be missing can.
    if (r.checkpoint !== "between") return "only a point saved between the calls has runs with a kill";
    if (!r.killTook) return `${r.died} machine(s) never said they were done, and the kill does not account for that`;
    if (r.ledgerInvented > 0) return `${r.ledgerInvented} answer(s) in the ledger have no receipt`;
    if (r.invented > 0) return `${r.invented} repaired span(s) carry an answer beyond the receipts`;
    if (r.unanswered > 0) return `${r.unanswered} repaired span(s) have no answer`;
    if (r.unexplained > 0) return `the kill does not explain ${r.unexplained} call(s) without a repaired span or an answer in the ledger`;
    if (r.ledgerVerdict !== "VERIFIED" && r.ledgerVerdict !== "UNVERIFIED") return "there is no verdict";
    // It was over before anything was killed.
    if (!r.plan) return "the call before the point must have one receipt, and its answer in a repaired span and in the ledger";
    if (r.ledgerVerdict === "VERIFIED") return r.ledgerMatches && r.ledgerSettled ? undefined : "the verdict is VERIFIED, and the run does not bear it out";
    return r.ledgerProblems > 0 ? undefined : "the verdict is UNVERIFIED, and no problem says why";
  }
  if (tallied.has(r.agent)) {
    if (!r.ledgerMatches) return "the ledger and the receipts disagree";
    const want = forkedInFlight ? "UNVERIFIED" : "VERIFIED";
    if (r.ledgerVerdict !== want) return `the verdict is ${r.ledgerVerdict}, and ${want} was due`;
    if (want === "VERIFIED" && !r.ledgerSettled) return "the verdict is VERIFIED, and the ledger lists a problem, a failed call or an open epoch";
  }
  if (r.invented > 0) return `${r.invented} repaired span(s) carry an answer beyond the receipts`;
  // Every fork of a call in flight ends its own copy of the span, and only one of them has the answer.
  if (r.unanswered > 0 && !forkedInFlight) return `${r.unanswered} repaired span(s) have no answer`;
  // After a flush, the stock exporter loses a fork's one unsent call to a dead connection, and says so.
  const excused = stock.has(r.agent) && r.flush && !forkedInFlight ? r.lost : 0;
  return r.missing > excused ? `${r.missing} receipt(s) have no repaired span, and ${excused} could be excused` : undefined;
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { brief: { type: "boolean", default: false } } });
  const base = positionals[0] ?? "runs/live";
  const directories = existsSync(join(base, "manifest.json")) ? [base] : readdirSync(base).sort().map((name) => join(base, name)).filter((path) => existsSync(join(path, "manifest.json")));
  const rows: Checked[] = [];
  const faults: string[] = [];
  for (const directory of directories) {
    try {
      const row = verify(directory);
      rows.push(row);
      const fault = wrong(row);
      if (fault) faults.push(`${row.run}: ${fault}`);
    } catch (error) {
      faults.push(`${directory}: cannot be checked: ${String(error)}`);
    }
  }
  console.log(values.brief ? brief(rows) : table(rows));
  for (const row of rows) for (const problem of row.problems) console.log(`\n${row.run}\n  ${problem}`);
  for (const fault of faults) console.error(`\nWRONG ${fault}`);
  console.log(`\n${rows.length} run(s) checked, ${faults.length} wrong`);
  process.exitCode = faults.length > 0 || rows.length === 0 ? 1 : 0;
}
