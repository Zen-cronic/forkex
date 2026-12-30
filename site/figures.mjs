// Drawings that the build puts into the page. They use the chart's own paper, inks and rods.
const text = (x, y, words, name, size, anchor = "start") => `<text class="${name}" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;

const disc = (x, y, size) => `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30.5" class="sheet edge"/><path class="ink" d="M18 11Q13 32 18 53.5H27.5Q22.5 32 27.5 11Z"/><path class="made" d="M28.5 23L35 11H50V23Z"/><path class="kept" d="M27.8 29.5L35 41.5H49.5V29.5Z"/></svg>`;
// A machine is a small round chart. All three carry the same line, since the copies start with the source's memory.
const machine = (x, y) => `${[52, 40, 28, 16].map((r, i) => `<circle class="${i ? "fine" : "sheet thin"}" cx="${x}" cy="${y}" r="${r}"/>`).join("")}<path class="line kept" stroke-width="5" d="M${x} ${y + 22}A22 22 0 0 1 ${x - 22} ${y}L${x - 34} ${y}A34 34 0 0 1 ${x} ${y - 34}"/><circle class="post" cx="${x}" cy="${y}" r="6"/>`;
const names = ["Source", "Copy 1", "Copy 2"], results = ["the source", "a copy", "a copy"];

/** How Forkallie learns which machine is calling. `ids` are the three machine IDs that Virtax answered. 1400 by 556 units. */
export function asking(name, ids) {
  const rows = ids.map((id, i) => {
    const y = 196 + i * 142;
    return `${machine(56, y)}${text(130, y - 18, names[i], "strong", 38)}${text(130, y + 42, "“I am the source”", "plain", 30)}<path class="wire" d="M110 ${y}H354"/><path class="head" d="M374 ${y}l-22 -11v22z"/>
${i ? `<path class="bold" d="M380 ${y - 71}H902"/>` : ""}${text(404, y + 11, id, "id", 30)}${i ? `<path class="ink" d="M720 ${y - 28}h148v56h-148z"/>` : ""}${text(794, y + 12, results[i], i ? "strong light" : "strong", 34, "middle")}`;
  }).join("");
  return `<path class="sheet edge" d="M378 4h526v548h-526z"/><path class="bold" d="M380 125H902"/>${disc(402, 26, 78)}${text(500, 80, `${name} host service`, "strong", 42)}${rows}
<path class="wire" d="M906 268H1182"/><path class="head" d="M1202 268l-22 -11v22z"/>${text(1054, 244, "whoIs(address)", "strong", 34, "middle")}<path class="wire" d="M1206 400H926"/><path class="head" d="M906 400l22 -11v22z"/>${text(1054, 376, "machine ID", "strong", 34, "middle")}
<path class="ink" d="M1204 125h196v427h-196z"/>${text(1302, 328, "Virtax", "strong light", 46, "middle")}${text(1302, 378, "worker", "strong light", 46, "middle")}<circle class="screw" cx="1302" cy="150" r="6"/><circle class="screw" cx="1302" cy="526" r="6"/>`;
}

/** The same for a narrow screen, from top to bottom. 420 by 700 units. */
export function askingNarrow(name, ids) {
  const columns = ids.map((id, i) => {
    const x = 70 + i * 140;
    return `${machine(x, 94)}${text(x, 28, names[i], "strong", 27, "middle")}${text(x, 178, "“I am the", "plain", 23, "middle")}${text(x, 204, "source”", "plain", 23, "middle")}<path class="wire" d="M${x} 218V252"/><path class="head" d="M${x} 270l-10 -20h20z"/>${i ? `<path class="bold" d="M${x - 70} 340V438"/>` : ""}${text(x, 372, id, "id", 19, "middle")}${i ? `<path class="ink" d="M${x - 50} 388h100v38h-100z"/>` : ""}${text(x, 415, results[i], i ? "strong light" : "strong", 24, "middle")}`;
  }).join("");
  return `<path class="sheet edge" d="M2 272h416v168H2z"/><path class="bold" d="M4 338H416"/>${disc(34, 284, 44)}${text(94, 317, `${name} host service`, "strong", 32)}${columns}
<path class="wire" d="M200 442V566"/><path class="head" d="M200 584l-10 -20h20z"/><path class="wire" d="M250 584V460"/><path class="head" d="M250 442l-10 20h20z"/>${text(180, 522, "whoIs(address)", "strong", 26, "end")}${text(270, 522, "machine ID", "strong", 26)}
<path class="ink" d="M2 586h416v90H2z"/>${text(210, 642, "Virtax worker", "strong light", 34, "middle")}`;
}

/** What the trace shows and what was really called, for a fork at three moments. 900 by 560 units. */
export function readings(columns) {
  const left = 52, y = (value) => 452 - value * 62, x = (i) => left + i * 196, end = x(3), top = 6.75;
  let fine = "", bold = "", out = "";
  for (let v = 0; v <= top; v += 0.25) (v % 2 ? (fine += `M${left} ${y(v)}H${end}`) : (bold += `M${left} ${y(v)}H${end}`));
  for (let i = 0; i <= 30; i++) { const at = left + i * 19.6, d = `M${at.toFixed(1)} ${y(0)}Q${(at + 8).toFixed(1)} ${y(top / 2)} ${at.toFixed(1)} ${y(top)}`; i % 10 ? (fine += d) : (bold += d); }
  out += `<path class="fine" d="${fine}"/><path class="bold" d="${bold}"/>`;
  for (const v of [0, 2, 4, 6]) out += text(left - 16, y(v) + 10, v, "print", 30, "end");
  const { spans, ids } = columns[0];
  for (const [value, words] of [[spans, `${spans} spans`], [ids, `${ids} IDs`]]) out += `<path class="line ink-line" stroke-width="6" d="M${left} ${y(value) - 3}H${end + 14}"/>${text(end + 26, y(value) - 6, "Trace shows", "strong", 32)}${text(end + 26, y(value) + 30, words, "strong", 36)}`;
  columns.forEach(({ calls, words }, i) => {
    const middle = x(i) + 98;
    out += `<path class="line made" stroke-width="8" d="M${x(i) + 10} ${y(calls) + 5}H${x(i + 1) - 10}"/>${text(middle, y(calls) + 52, `${calls} real calls`, "count", 36, "middle")}`;
    words.forEach((line, k) => { out += text(middle, 496 + k * 34, line, "strong", 29, "middle"); });
  });
  return out;
}

/** One piece of the results strip: a pen mark for each run, full when VERIFIED and hollow when not, with their names on the paper. */
export function marks(yes, no) {
  // The last hollow marks need room for their name, which is wider than one mark.
  const step = 12, split = 66 + yes * 36, width = no ? Math.ceil(Math.max(split + 170, split + no * 36) / 36) * 36 : 252, height = 192, arc = (at) => `M${at} 0Q${at + 7} ${height / 2} ${at} ${height}`;
  let fine = "", bold = "", pens = "";
  for (let at = 0; at <= width; at += step) (at % 36 ? (fine += arc(at)) : (bold += arc(at)));
  for (let at = 0; at <= height; at += step) (at % 36 ? (fine += `M0 ${at}H${width}`) : (bold += `M0 ${at}H${width}`));
  for (let i = 0; i < yes + no; i++) pens += `<path class="mark${i < yes ? " yes" : ""}" d="M${i < yes ? 30 + i * 36 : split + (i - yes) * 36} 58h20v112h-20z"/>`;
  const label = `${yes} VERIFIED${no ? `, ${no} UNVERIFIED` : ""}`;
  return `<svg class="figure" viewBox="0 0 ${width} ${height}" role="img" aria-label="${label}"><path class="fine" d="${fine}"/><path class="bold" d="${bold}"/>${pens}${text(29, 40, `${yes} VERIFIED`, "tag", 25)}${no ? text(split - 1, 40, `${no} UNVERIFIED`, "tag", 25) : ""}</svg>`;
}
