// The promise, tried at random: a run that is VERIFIED has exactly the operations the provider received.
// Machines here are plain data, so one can be copied at any step, as a Point copies it. Messages get lost both ways.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Ledger, type ClaimRequest, type SettleRequest } from "../src/core/ledger.ts";

interface Task { step: "claim" | "send" | "answered" | "settle" | "over"; asked?: ClaimRequest; key?: { epoch: string; seq: number }; response?: string; settlement?: SettleRequest }
/** The memory of src/client/index.ts, and the program that uses it. */
interface Machine { id: string; epoch: string | null; last: number; missed: number; open: string[]; tasks: Task[]; toStart: number; closed: boolean }

function play(seed: number, lossy: boolean): { verdict: string; correct: boolean; forks: number } {
  let state = seed;
  const random = (): number => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const chance = (p: number): boolean => random() < p;
  let made = 0;
  // Fresh values come from outside every machine, as they do from the kernel.
  const fresh = (what: string): string => `${what}-${String(++made).padStart(18, "0")}`;
  const ledger = new Ledger(":memory:");
  const receipts: string[] = [];
  const machines: Machine[] = [{ id: "m0", epoch: null, last: 0, missed: 0, open: [], tasks: [], toStart: 1 + Math.floor(random() * 4), closed: false }];
  let forks = 0;
  const deliver = <T>(work: () => T): T | undefined => {
    if (lossy && chance(0.1)) return undefined;
    const answer = work();
    return lossy && chance(0.1) ? undefined : answer;
  };

  for (let steps = 0; steps < 2_000; steps++) {
    const alive = machines.filter(({ closed }) => !closed);
    if (alive.length === 0) break;
    const m = alive[Math.floor(random() * alive.length)]!;
    if (machines.length < 5 && chance(0.12)) {
      machines.push({ ...structuredClone(m), id: `m${machines.length}` });
      forks++;
      continue;
    }
    if (m.toStart > 0 && (m.tasks.length === 0 || (m.epoch !== null && chance(0.4)))) {
      m.toStart--;
      m.tasks.push({ step: "claim" });
      continue;
    }
    const waiting = m.tasks.filter(({ step }) => step !== "over");
    const task = waiting[Math.floor(random() * waiting.length)];
    if (!task) {
      const answer = deliver(() => ledger.present(m.id, { run: "r", epoch: m.epoch, last: m.last, nonce: fresh("present"), missed: m.missed, open: m.open }));
      // A machine that gives up here just stops, as a crashed one does.
      if (answer || chance(0.2)) m.closed = true;
      continue;
    }
    if (task.step === "claim") {
      // Written once and sent again as it was, as the client does.
      const asked = (task.asked ??= { run: "r", epoch: m.epoch, last: m.last, nonce: fresh("claim"), name: "chat", input: "h", missed: m.missed, open: [...m.open] });
      const answer = deliver(() => ledger.claim(m.id, asked));
      if (!answer) {
        if (chance(0.3)) {
          // Out of patience: the work runs unclaimed.
          receipts.push(fresh("answer"));
          m.missed++;
          task.step = "over";
        }
      } else if ("forked" in answer) {
        if (m.epoch === asked.epoch) Object.assign(m, { epoch: answer.forked.epoch, last: 0 });
        delete task.asked;
      } else {
        m.epoch ??= answer.granted.epoch;
        if (m.epoch === answer.granted.epoch) m.last = Math.max(m.last, answer.granted.seq);
        m.missed -= asked.missed;
        m.open.push(`${answer.granted.epoch}#${answer.granted.seq}`);
        Object.assign(task, { step: "send", key: answer.granted });
      }
    } else if (task.step === "send") {
      const response = fresh("answer");
      receipts.push(response);
      Object.assign(task, { step: "answered", response });
    } else if (task.step === "answered") {
      const settlement = { run: "r", ...task.key!, current: "", last: 0, nonce: fresh("settle"), outcome: "ok", response: task.response! } satisfies SettleRequest;
      Object.assign(task, { step: "settle", settlement });
    } else {
      const answer = deliver(() => ledger.settle(m.id, { ...task.settlement!, current: m.epoch!, last: m.last }));
      if (answer) m.open = m.open.filter((key) => key !== `${task.key!.epoch}#${task.key!.seq}`);
      if (answer || chance(0.1)) task.step = "over";
    }
  }
  ledger.expect("r", machines.map(({ id }) => id));
  const report = ledger.report("r");
  ledger.close();
  const counted = report.operations.map(({ response }) => response).sort();
  return { verdict: report.verdict, correct: JSON.stringify(counted) === JSON.stringify([...receipts].sort()), forks };
}

for (const lossy of [false, true]) {
  test(`no run in 4,000 is vouched for wrongly, ${lossy ? "with messages lost" : "with none lost"}`, () => {
    let verified = 0, forked = 0;
    for (let seed = 1; seed <= 4_000; seed++) {
      const { verdict, correct, forks } = play(seed, lossy);
      if (verdict === "VERIFIED") {
        assert.ok(correct, `seed ${seed} is VERIFIED and wrong`);
        verified++;
        if (forks > 0) forked++;
      } else if (!lossy) assert.fail(`seed ${seed} lost nothing and is UNVERIFIED`);
    }
    // The test must not pass by never vouching for anything.
    assert.ok(forked > (lossy ? 200 : 2_000), `only ${forked} forked runs of ${verified} were verified`);
  });
}
