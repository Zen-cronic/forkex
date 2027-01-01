// The calls that are certainly undone, in the random histories of several workers: machines move, messages and workers are
// lost, journals arrive late and in any order, and machines are stopped before they close. At every report that is asked for,
// also with a part of it missing, what the machines in place hold is read from their clients.
//   FORKEX_WORKER_RUNS=5000 FORKEX_SEED=1 node --test test/at-least-workers.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Report } from "../src/core/ledger.ts";
import { atLeast } from "../src/core/memory.ts";
import { wrongly } from "./at-least-of.ts";
import { play, type Machine } from "./play.ts";
import { Spread, type Kind } from "./spread.ts";
import { loadCollector, loadStation } from "./workers.ts";

const runs = Number(process.env["FORKEX_WORKER_RUNS"] ?? 120), first = Number(process.env["FORKEX_SEED"] ?? 1);
interface Said { unverified: number; undone: number; open: number; mistakes: string[] }

/** Looks at every report that the history asks for. */
class Asked extends Spread {
  readonly said: Said = { unverified: 0, undone: 0, open: 0, mistakes: [] };
  #machines: readonly Machine[] = [];
  override turn(...[clock, machines, ...more]: Parameters<Spread["turn"]>): Promise<boolean> {
    this.#machines = machines;
    return super.turn(clock, machines, ...more);
  }
  override report(): Report {
    const report = super.report(), answer = atLeast(report), { said } = this;
    if (!answer.sure) return report;
    const replaced = new Set(this.#machines.map(({ replaces }) => replaces)), standing = this.#machines.filter(({ id }) => !replaced.has(id)).flatMap(({ ever }) => ever);
    const { undone, open } = wrongly(answer, standing);
    if (undone.length + open.length > 0) said.mistakes.push(`${report.verdict}: a machine in place remembers ${[...undone, ...open].join(", ")}`);
    if (report.verdict === "UNVERIFIED") {
      said.unverified++;
      said.undone += answer.undone.length;
      said.open += answer.open.length;
    }
    return report;
  }
}
for (const [what, kind] of [["", {}], [" with machines that live twice", { lives: true }]] as const satisfies [string, Kind][]) {
  test(`no call named in ${runs} histories over several workers${what} is one that a machine in place remembers`, async (context) => {
    const classes = { Station: await loadStation(), Collector: await loadCollector() }, mistakes: string[] = [], sum = { unverified: 0, undone: 0, open: 0 };
    for (let seed = first; seed < first + runs; seed++) {
      let asked: Asked | undefined;
      await play(seed, true, undefined, undefined, (random, harsh) => (asked = new Asked(random, harsh, classes, kind)));
      const { said } = asked!;
      mistakes.push(...said.mistakes.map((one) => `seed ${seed}: ${one}`));
      for (const part of ["unverified", "undone", "open"] as const) if (said[part] > 0) sum[part]++;
    }
    context.diagnostic(`histories with a sure answer of an UNVERIFIED run, with calls undone, and with calls open: ${Object.values(sum).join(", ")}`);
    assert.deepEqual(mistakes.slice(0, 5), [], `${mistakes.length} mistakes`);
    // Two lives of one machine are mostly found out, and then nothing is sure.
    if (runs >= 120 && !("lives" in kind)) assert.ok(Object.values(sum).every((histories) => histories > 0), "the histories say too little");
  });
}
