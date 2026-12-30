// Drawings that the build puts into the page. They use the chart's own pens and thin lines.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const text = (x, y, words, name, size, anchor = "start") => `<text class="${name}" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;

const logo = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "public/logo.svg"), "utf8").trim();
const disc = (x, y, size) => logo.replace("<svg ", `<svg x="${x}" y="${y}" width="${size}" height="${size}" `);
// A machine is a small round chart. All three carry the same line, since the copies start with the source's memory.
const machine = (x, y) => `${[52, 40, 28, 16].map((r, i) => `<circle class="${i ? "fine" : "sheet thin"}" cx="${x}" cy="${y}" r="${r}"/>`).join("")}<path class="line kept" stroke-width="7" d="M${x} ${y + 22}A22 22 0 0 1 ${x - 22} ${y}L${x - 34} ${y}A34 34 0 0 1 ${x} ${y - 34}"/><circle class="post" cx="${x}" cy="${y}" r="6"/>`;
const names = ["Source", "Copy 1", "Copy 2"], results = ["the source", "a copy", "a copy"];

/** How Forkex learns which machine is calling. `ids` are the three machine IDs that Virtax answered. 1400 by 556 units. */
export function asking(name, ids) {
  const rows = ids.map((id, i) => {
    const y = 196 + i * 142;
    return `${machine(56, y)}${text(130, y - 18, names[i], "strong", 38)}${text(130, y + 42, "“I am the source”", "plain", 30)}<path class="wire" d="M110 ${y}H354"/><path class="head" d="M374 ${y}l-22 -11v22z"/>
${i ? `<path class="bold" d="M380 ${y - 71}H902"/>` : ""}${text(404, y + 11, id, "id", 30)}${i ? `<path class="block" d="M720 ${y - 28}h148v56h-148z"/>` : ""}${text(794, y + 12, results[i], "strong", 34, "middle")}`;
  }).join("");
  return `<path class="sheet edge" d="M378 4h526v548h-526z"/><path class="bold" d="M380 125H902"/>${disc(402, 26, 78)}${text(500, 80, `${name} host service`, "strong", 42)}${rows}
<path class="wire" d="M906 268H1182"/><path class="head" d="M1202 268l-22 -11v22z"/>${text(1054, 244, "whoIs(address)", "strong", 34, "middle")}<path class="wire" d="M1206 400H926"/><path class="head" d="M906 400l22 -11v22z"/>${text(1054, 376, "machine ID", "strong", 34, "middle")}
<path class="block" d="M1204 125h196v427h-196z"/>${text(1302, 328, "Virtax", "strong", 46, "middle")}${text(1302, 378, "worker", "strong", 46, "middle")}<circle class="screw" cx="1302" cy="150" r="6"/><circle class="screw" cx="1302" cy="526" r="6"/>`;
}

/** The same for a narrow screen, from top to bottom. 420 by 700 units. */
export function askingNarrow(name, ids) {
  const columns = ids.map((id, i) => {
    const x = 70 + i * 140;
    return `${machine(x, 94)}${text(x, 28, names[i], "strong", 27, "middle")}${text(x, 178, "“I am the", "plain", 23, "middle")}${text(x, 204, "source”", "plain", 23, "middle")}<path class="wire" d="M${x} 218V252"/><path class="head" d="M${x} 270l-10 -20h20z"/>${i ? `<path class="bold" d="M${x - 70} 340V438"/>` : ""}${text(x, 372, id, "id", 19, "middle")}${i ? `<path class="block" d="M${x - 50} 388h100v38h-100z"/>` : ""}${text(x, 415, results[i], "strong", 24, "middle")}`;
  }).join("");
  return `<path class="sheet edge" d="M2 272h416v168H2z"/><path class="bold" d="M4 338H416"/>${disc(34, 284, 44)}${text(94, 317, `${name} host service`, "strong", 32)}${columns}
<path class="wire" d="M200 442V566"/><path class="head" d="M200 584l-10 -20h20z"/><path class="wire" d="M250 584V460"/><path class="head" d="M250 442l-10 20h20z"/>${text(180, 522, "whoIs(address)", "strong", 26, "end")}${text(270, 522, "machine ID", "strong", 26)}
<path class="block" d="M2 586h416v90H2z"/>${text(210, 642, "Virtax worker", "strong", 34, "middle")}`;
}

/** What the trace shows and what was really called, for a fork at three moments. 900 by 560 units. */
export function readings(columns) {
  const left = 52, y = (value) => 452 - value * 62, x = (i) => left + i * 196, end = x(3), top = 6.75;
  let out = `<path class="bold" d="${[0, 2, 4, 6].map((v) => `M${left} ${y(v)}H${end}`).join("")}${[0, 1, 2, 3].map((i) => `M${x(i)} ${y(0)}V${y(top)}`).join("")}"/>`;
  for (const v of [0, 2, 4, 6]) out += text(left - 16, y(v) + 10, v, "print", 30, "end");
  const { spans, ids } = columns[0];
  for (const [value, words] of [[spans, `${spans} spans`], [ids, `${ids} IDs`]]) out += `<path class="level" stroke-width="6" d="M${left} ${y(value) - 3}H${end + 14}"/>${text(end + 26, y(value) - 6, "Trace shows", "strong", 32)}${text(end + 26, y(value) + 30, words, "strong", 36)}`;
  columns.forEach(({ calls, words }, i) => {
    const middle = x(i) + 98;
    out += `<path class="line made" stroke-width="13" d="M${x(i) + 10} ${y(calls) + 8}H${x(i + 1) - 10}"/>${text(middle, y(calls) + 56, `${calls} real calls`, "count", 36, "middle")}`;
    words.forEach((line, k) => { out += text(middle, 496 + k * 34, line, "strong", 29, "middle"); });
  });
  return out;
}

/** A small number in words, and how often something happened. */
export const word = (count) => ["no", "one", "two", "three", "four", "five", "six"][count] ?? String(count);
export const times = (count) => ["never", "once", "twice"][count] ?? `${word(count)} times`;

const REASONS = {
  uncertain: ["Call in flight at the fork"],
  silent: ["Copy killed before its first report", "fork"],
  unsettled: ["Machine killed during a call", "fork", "machine"],
  missed: ["Calls made while Forkex was down", "service"],
};
/** Why a recorded run is UNVERIFIED, in a few words: the first problem in its ledger, and what its manifest says was killed. It stops when it has no words for them. */
export function reason({ run, kill, rollback }, { problems }) {
  const killed = kill?.what ?? (rollback === "killed" ? "machine" : undefined), [words, ...needs] = REASONS[problems[0]?.kind] ?? [];
  if (!words || (needs.length && !needs.includes(killed))) throw new Error(`${run}: no words for the reason "${problems[0]?.kind}"`);
  return words;
}
