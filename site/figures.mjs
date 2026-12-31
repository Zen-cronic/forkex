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

/** How Forkex learns which machine is calling. `ids` are the three machine IDs that Virtax answered. 1400 by 446 units. Its words stay smaller than the heading above it. */
export function asking(name, ids) {
  const rows = ids.map((id, i) => {
    const y = 154 + i * 116;
    return `${machine(56, y)}${text(130, y - 14, names[i], "strong", 28)}${text(130, y + 34, "“I am the source”", "plain", 25)}<path class="wire" d="M110 ${y}H374"/><path class="head" d="M394 ${y}l-20 -10v20z"/>
${i ? `<path class="bold" d="M400 ${y - 58}H882"/>` : ""}${text(424, y + 9, id, "id", 25)}${i ? `<path class="block" d="M736 ${y - 24}h120v48h-120z"/>` : ""}${text(796, y + 9, results[i], "strong", 27, "middle")}`;
  }).join("");
  return `<path class="sheet edge" d="M398 4h486v438h-486z"/><path class="bold" d="M400 96H882"/>${disc(420, 22, 56)}${text(492, 60, name, "strong", 34)}${rows}
<path class="wire" d="M886 212H1182"/><path class="head" d="M1202 212l-20 -10v20z"/>${text(1044, 194, "“Whose address is this?”", "strong", 27, "middle")}<path class="wire" d="M1206 328H906"/><path class="head" d="M886 328l20 -10v20z"/>${text(1044, 310, "The machine’s ID", "strong", 27, "middle")}
<path class="block" d="M1204 96h194v346h-194z"/>${text(1301, 280, "Virtax", "strong", 31, "middle")}<circle class="screw" cx="1301" cy="120" r="5"/><circle class="screw" cx="1301" cy="418" r="5"/>`;
}

/** The same for a narrow screen, from top to bottom. 420 by 700 units. */
export function askingNarrow(name, ids) {
  const columns = ids.map((id, i) => {
    const x = 70 + i * 140;
    return `${machine(x, 94)}${text(x, 28, names[i], "strong", 27, "middle")}${text(x, 178, "“I am the", "plain", 23, "middle")}${text(x, 204, "source”", "plain", 23, "middle")}<path class="wire" d="M${x} 218V252"/><path class="head" d="M${x} 270l-10 -20h20z"/>${i ? `<path class="bold" d="M${x - 70} 340V438"/>` : ""}${text(x, 372, id, "id", 19, "middle")}${i ? `<path class="block" d="M${x - 50} 388h100v38h-100z"/>` : ""}${text(x, 415, results[i], "strong", 24, "middle")}`;
  }).join("");
  return `<path class="sheet edge" d="M2 272h416v168H2z"/><path class="bold" d="M4 338H416"/>${disc(34, 284, 44)}${text(94, 317, name, "strong", 34)}${columns}
<path class="wire" d="M200 442V566"/><path class="head" d="M200 584l-10 -20h20z"/><path class="wire" d="M250 584V460"/><path class="head" d="M250 442l-10 20h20z"/>${text(180, 506, "“Whose address", "strong", 25, "end")}${text(180, 536, "is this?”", "strong", 25, "end")}${text(270, 506, "The machine’s", "strong", 25)}${text(270, 536, "ID", "strong", 25)}
<path class="block" d="M2 586h416v90H2z"/>${text(210, 642, "Virtax", "strong", 34, "middle")}`;
}

/** What was done to the recorded runs, one name for each folder of them. The page and the README's picture both use these. */
export const GROUPS = [
  { title: "Forked", other: "1 as a control", note: "One was not forked, to compare." },
  { title: "Rolled back", other: "1 hibernated", note: "One was hibernated instead: paused, with its memory on disk." },
  { title: "A copy or Forkex killed", note: "VERIFIED where the copy had already called <code>close()</code>, or where Forkex came back with its ledger and had missed no call." },
  { title: "OpenAI SDK, calling the test provider" },
];

/** A small number in words, and how often something happened. */
export const word = (count) => ["no", "one", "two", "three", "four", "five", "six"][count] ?? String(count);
export const times = (count) => ["never", "once", "twice"][count] ?? `${word(count)} times`;

const REASONS = {
  uncertain: ["Forked during a call"],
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
