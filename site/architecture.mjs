// Draws the architecture diagram, with the page's own pens, lines and typefaces:
//   node site/architecture.mjs                         the two pictures in the main README, for a wide column and for a phone
//   node site/architecture.mjs --film DIRECTORY        1920 by 1080, whole and in five steps that follow one call. The lowest 160 px stay empty.
//   node site/architecture.mjs --workers DIRECTORY     the same for a run over two workers. Not for use until that version ships.
// It needs Google Chrome. CHROME can name another copy of it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, ".."), read = (...path) => readFileSync(join(...path), "utf8");

// The figures are those of the recorded run that was rolled back once: two calls, back to the point between them, one more call.
const runs = join(root, "evidence/2026-12-30-rollbacks"), once = readdirSync(runs).filter((name) => name.includes("-between-rollback-once-0-"));
if (once.length !== 1) throw new Error(`expected one run that was rolled back once, found ${once.length}`);
const recorded = (file) => JSON.parse(read(runs, once[0], file));
const ledger = recorded("ledger.json"), { undone } = recorded("undone.json"), machines = recorded("manifest.json").machines;
const made = ledger.count, forgotten = undone.undone.length, remembered = machines.at(-1).done.answers.length;
if (ledger.verdict !== "VERIFIED" || !undone.sure || machines.length !== 2 || machines[0].done.answers.length !== 2 || made !== 3 || forgotten !== 1 || remembered !== 2) throw new Error("the drawing is made for 3 calls, 1 undone and 2 remembered, on 2 machines");

const text = (x, y, words, size, name = "strong", anchor = "start") => `<text class="${name}" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;
const box = (x, y, width, height, name = "block") => `<path class="${name}" d="M${x} ${y}h${width}v${height}h${-width}z"/>`;
const rule = (d) => `<path class="bold" d="${d}"/>`;
/** A line through the given corners, with a head at its end that points `way`. */
const WAYS = { down: [0, 1], up: [0, -1], right: [1, 0], left: [-1, 0] };
const arrow = (way, corners, name = "", size = 20) => {
  const [x, y] = corners.at(-1), [right, down] = WAYS[way], half = size / 2, path = [...corners.slice(0, -1), [x - right * size * .8, y - down * size * .8]].map((corner) => corner.join(" ")).join("L");
  return `<path class="wire ${name}" d="M${path}"/><path class="head ${name}" d="M${x} ${y}l${-right * size - down * half} ${-down * size - right * half}l${down * size} ${right * size}z"/>`;
};
const number = (x, y, n, size = 36) => `<path class="number" d="M${x} ${y - size / 2}h${size}v${size}h${-size}z"/>${text(x + size / 2, y + size * .31, n, size * .86, "on-number", "middle")}`;
const logo = (x, y, size) => `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 64 64"><circle class="logo-disc" cx="32" cy="32" r="32"/><path class="logo-stem" d="M20 11Q14.5 32 20 54H28.5Q23 32 28.5 11Z"/><path class="logo-upper" d="M29.4 22.5L36 11H51V22.5Z"/><path class="logo-lower" d="M28.4 28.5L35 40H48.5V28.5Z"/></svg>`;
/** A pen's line, as on the page's chart: red rises when a call is written in the ledger, blue counts what a machine remembers. */
const pen = (name, width, d) => `<path class="line ${name}" stroke-width="${width}" d="${d}"/>`;
const figures = [[made, "calls made", "count"], [forgotten, "undone by the rollback", "strong"], [remembered, "remembered", "kept"]];

/**
 * The whole system, 1400 by 690 units. `upTo` stops after that many of the five steps of the film.
 * `workers` cuts the drawing between the two machines: each worker then has a service and a journal of its own, and one collector joins them.
 */
export function wide({ upTo = 5, workers = false } = {}) {
  const from = (step, drawing) => (upTo >= step ? drawing : "");
  const top = 118, machine = 148, under = 310;
  // Where things stand when all is on one worker, and when it is cut in two.
  const { service, end, band, foot, old, start, stop, one, three, five, tower } = workers
    ? { service: 396, end: 552, band: 602, foot: 660, old: 192, start: 292, stop: 972, one: 302, three: 492, five: 680, tower: 1024 }
    : { service: 402, end: 578, band: 628, foot: 690, old: 278, start: 372, stop: 912, one: 390, three: 580, five: 770, tower: 1010 };
  const call = five - 24, written = three - 20;
  // How far the pens have drawn after each step.
  const now = [0, one + 30, three + 60, stop - 2, stop, stop][upTo];
  const step = (n, x, way, first, second) => `${way === "down" ? arrow("down", [[x + 18, under + 2], [x + 18, service - 2]]) : arrow("up", [[x + 18, service - 2], [x + 18, under + 2]])}${number(x, (under + service) / 2 + (way === "down" ? -4 : 4), n)}${text(x + 46, (under + service) / 2 - 8, first, 28)}${text(x + 46, (under + service) / 2 + 22, second, 28)}`;
  const provider = call - 135, middle = (tower + 1376) / 2;
  return `
${workers ? `${box(0, top, 240, foot - top, "sheet edge")}${box(1, band, 238, foot - band - 1, "base")}${text(120, foot - 19, "Virtax worker 1", 30, "strong", "middle")}${box(270, top, 730, foot - top, "sheet edge")}${box(271, band, 728, foot - band - 1, "base")}${text(635, foot - 19, "Virtax worker 2", 30, "strong", "middle")}`
    : `${box(0, top, 1400, foot - top, "sheet edge")}${box(1, band, 1398, foot - band - 1, "base")}${text(700, 670, "Virtax worker, which runs the machines", 32, "strong", "middle")}`}
${box(24, machine, old, under - machine)}${text(42, 184, workers ? "Old machine" : "Old machine, stopped", 28)}${pen("kept", 11, workers ? "M42 290H76V262H116V234H214" : "M42 290H116V262H190V234H300")}${text(workers ? 128 : 206, 272, "2 calls", 28, "kept")}
${arrow("right", [[26 + old, 262], [start - 2, 262]])}
${box(start, machine, stop - start, under - machine)}${text(one + 2, 184, "New machine, after a rollback", 28)}${text(one + 2, 220, "Agent and Forkex client", 28, "plain")}
${pen("kept", 11, `M${start + 2} 262H${upTo > 2 ? `${call + 40}V234H${stop - 2}` : now}`)}${text(one + 2, 297, "Remembers 1 call at first", 28, "kept")}${from(3, text(call + 56, 272, "then 2", 28, "kept"))}
${box(provider, 0, 270, 68)}${text(call, 45, "Model provider", 34, "strong", "middle")}
${workers ? `${box(24, service, old, end - service)}${logo(40, service + 12, 44)}${text(96, service + 45, "Forkex", 32)}${box(start, service, stop - start, end - service)}${logo(one + 2, service + 12, 44)}${text(one + 58, service + 45, "Forkex", 32)}`
    : `<path class="block" d="M24 ${service}H${tower}V${machine}H1376V${end}H24z"/>${logo(42, service + 12, 48)}${text(104, service + 47, "Forkex host service", 32)}`}
${workers ? `${pen("made", 11, "M42 534H92V508H146V482H214")}${pen("made", 11, `M${start + 2} 534H${upTo > 1 ? `${written}V508H${Math.min(now, stop - 2)}` : now}`)}${text(110, 541, "Journal", 28, "count")}${text(written + 22, 543, "Journal, written before each call", 28, "count")}`
    : `${pen("made", 11, `M42 560H112V532H196V504H${upTo > 1 ? `${written}V476H${upTo > 3 ? tower - 2 : now}` : now}`)}${text(222, 556, "Ledger file, written before each call", 28, "count")}${from(2, text(written + 16, 514, "3 calls", 28, "count"))}`}
${step(1, one, "down", "Ask for a", "call number")}
${from(2, `${arrow("down", [[one + 80, end + 2], [one + 80, band - 2]])}${number(one + 98, (end + band) / 2, 2)}${text(one + 144, (end + band) / 2 + 10, "Which machine is calling?", 28)}${arrow("up", [[one + 480, band - 2], [one + 480, end + 2]])}${text(one + 500, (end + band) / 2 + 10, "The new one", 28)}${step(3, three, "up", "Get the", "call number")}`)}
${from(3, `${arrow("up", [[call, machine - 2], [call, 70]], "made")}${number(call - 54, 93, 4)}${text(call + 20, 104, "Call the model", 28, "count")}`)}
${from(4, step(5, five, "down", "Send the", "answer’s ID"))}
${workers ? from(5, `${box(tower, machine, 1376 - tower, end - machine)}${logo(tower + 18, machine + 12, 44)}${text(tower + 74, machine + 45, "Forkex collector", 32)}
${arrow("down", [[880, under + 2], [880, service - 2]])}${text(894, 355, "Spans", 28)}<path class="wire" d="M120 ${foot + 2}V682M635 ${foot + 2}V682"/>${arrow("up", [[120, 682], [middle, 682], [middle, end + 2]])}${text(1016, 664, "Both journals", 28)}
${text(tower + 18, 244, "Repairs copied spans", 30)}`) : `${text(tower + 20, 211, "Repairs copied spans", 32)}${from(4, `${arrow("right", [[stop + 2, 200], [tower - 2, 200]])}${text((stop + tower) / 2 - 4, 186, "Spans", 28, "strong", "middle")}`)}`}
${from(4, `${arrow("up", [[middle, machine - 2], [middle, 70]])}${box(tower + 2, 0, 1374 - tower, 68)}${text(middle, 45, "OpenTelemetry collector", workers ? 30 : 32, "strong", "middle")}`)}
${from(5, `${rule(`M${tower + 2} 266H1374`)}${number(tower + 20, 302, 6)}${text(tower + 68, 312, "Read the report", 32)}${figures.map(([value, words, name], i) => `${text(tower + 20, 392 + i * 72, value, 66, name)}${text(tower + 72, 392 + i * 72, words, 28)}`).join("")}`)}
${workers ? `${text(0, 32, "Draft. Don’t use it before runs", 28)}${text(0, 66, "over several workers have shipped.", 28)}` : ""}`;
}

/** The same from top to bottom, for a phone: 436 by 960 units. */
export function narrow() {
  const step = (x, n, first, second, way) => `${arrow(way, way === "down" ? [[x, 368], [x, 482]] : [[x, 482], [x, 368]], "", 13)}<path class="gap-in-line" d="M${x - 48} ${n ? 392 : 410}h96v${n ? 68 : 28}h-96z"/>${n ? number(x - 13, 404, n, 26) : ""}${text(x, n ? 436 : 431, first, 19, "strong", "middle")}${text(x, 457, second, 19, "strong", "middle")}`;
  return `
${box(176, 0, 242, 48)}${text(297, 32, "Model provider", 25, "strong", "middle")}
${box(2, 88, 416, 802, "sheet edge")}
${box(14, 104, 318, 98)}${text(26, 130, "Old machine, stopped", 21)}${pen("kept", 7, "M26 188H120V170H214V152H330")}${text(226, 178, "2 calls", 20, "kept")}
${arrow("down", [[62, 204], [62, 236]], "", 13)}
${box(14, 238, 392, 128)}${text(26, 265, "New machine, after a rollback", 21)}${text(26, 291, "Agent and Forkex client", 20, "plain")}${pen("kept", 7, "M16 322H326V304H404")}${text(26, 351, "Remembers 1 call at first", 20, "kept")}${text(338, 330, "then 2", 20, "kept")}
${arrow("up", [[376, 236], [376, 50]], "made", 17)}${number(336, 68, 4, 26)}${text(326, 75, "Call the model", 20, "count", "end")}
${step(62, 1, "Ask for a", "call number", "down")}${step(161, 3, "Get the", "call number", "up")}${step(260, 5, "Send the", "answer’s ID", "down")}${step(359, 0, "Spans", "", "down")}
${box(14, 484, 392, 300)}${logo(26, 494, 38)}${text(74, 521, "Forkex host service", 25)}
${pen("made", 7, "M26 598H66V580H106V562H150V544H404")}${text(160, 569, "3 calls", 19, "count")}${text(122, 595, "Ledger file, written before each call", 19, "count")}
${rule("M16 612H404")}${number(26, 636, 6, 26)}${text(62, 643, "Read the report", 21)}
${figures.map(([value, words, name], i) => `${text([26, 158, 282][i], 702, value, 58, name)}${text([26, 158, 282][i], 728, words.replace(" by the rollback", ""), 20)}`).join("")}
${rule("M16 742H404")}${text(26, 770, "Repairs copied spans", 21)}
${arrow("down", [[30, 786], [30, 836]], "", 13)}${number(42, 811, 2, 26)}${text(75, 818, "Which machine is calling?", 19)}${arrow("up", [[294, 836], [294, 786]], "", 13)}${text(309, 818, "The new one", 19)}
${box(3, 838, 414, 51, "base")}${text(210, 871, "Virtax worker, which runs the machines", 21, "strong", "middle")}
${arrow("left", [[408, 763], [434, 763], [434, 936], [420, 936]], "", 13)}${box(134, 912, 284, 48)}${text(276, 944, "OpenTelemetry collector", 23, "strong", "middle")}`;
}

const own = `
.base { fill: var(--panel); stroke: var(--words); stroke-width: 1.8; }
.figure .wire.made { stroke: var(--made); stroke-width: 6; }
.figure .head.made { fill: var(--made); }
.figure text.kept { fill: var(--kept); }
.number { fill: var(--words); }
.figure text.on-number { fill: var(--ground); }
.gap-in-line { fill: var(--ground); }
.logo-disc { fill: #2a2d2c; }
.logo-stem { fill: var(--words); }
.logo-upper { fill: var(--made); }
.logo-lower { fill: var(--kept); }`;
const fonts = read(here, "public/tokens.css").replace(/url\("(fonts\/[^"]+)"\)/g, (_, file) => `url(data:font/woff2;base64,${readFileSync(join(here, "public", file)).toString("base64")})`);
const styles = `${fonts}${read(here, "public/page.css").replace(/max-width: \d+px/g, "max-width: 1px")}${own} html, body { overflow: hidden; }`;

function picture(path, width, height, scale, body) {
  mkdirSync(dirname(path), { recursive: true });
  const work = mkdtempSync(join(tmpdir(), "architecture-"));
  try {
    writeFileSync(join(work, "page.html"), `<!doctype html><meta charset="utf-8"><style>${styles}</style>${body}`);
    execFileSync(process.env.CHROME ?? "google-chrome", ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--force-device-scale-factor=${scale}`, `--user-data-dir=${join(work, "profile")}`, `--window-size=${width},${height}`, "--virtual-time-budget=2000", `--screenshot=${path}`, `file://${join(work, "page.html")}`], { stdio: "ignore" });
    console.log(path);
  } finally { rmSync(work, { recursive: true, force: true }); }
}
const inColumn = (path, options) => picture(path, 830, 424, 2, `<svg class="figure" viewBox="-24 -24 1448 740">${wide(options)}</svg>`);
const onFilm = (path, options) => picture(path, 1920, 1080, 1, `<svg class="figure" viewBox="-68 -36 1536 864">${wide(options)}</svg>`);

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [kind, directory] = process.argv.slice(2);
  if (kind && (!["--film", "--workers"].includes(kind) || !directory)) throw new Error("use it alone, or with --film DIRECTORY or --workers DIRECTORY");
  const to = (name) => join(resolve(directory), name);
  if (kind === "--film") { onFilm(to("whole.png")); for (let upTo = 1; upTo <= 5; upTo++) onFilm(to(`step-${upTo}.png`), { upTo }); }
  else if (kind === "--workers") { inColumn(to("readme.png"), { workers: true }); onFilm(to("film.png"), { workers: true }); }
  else { inColumn(join(root, "docs/images/architecture.png")); picture(join(root, "docs/images/architecture-phone.png"), 360, 784, 3, `<svg class="figure" viewBox="-6 -10 450 980">${narrow()}</svg>`); }
}
