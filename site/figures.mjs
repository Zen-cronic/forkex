// Drawings that the build puts into the page. They use the chart's own paper, inks and rods.
const text = (x, y, words, name, size, anchor = "start") => `<text class="${name}" x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}">${words}</text>`;

/** How Forkallie learns which machine is calling: the machines ask it, and it asks the Virtax worker. 920 by 590 units. */
export function asking(name) {
  const machine = (y, title, says) => {
    // A machine is a small round chart. All three carry the same line, since the copies start with the source's memory.
    const rings = [60, 46, 32, 18].map((r, i) => `<circle class="${i ? "fine" : "sheet"}" cx="64" cy="${y}" r="${r}"/>`).join("");
    const line = `<path class="line kept" stroke-width="5" d="M64 ${y + 25}A25 25 0 0 1 39 ${y}L25 ${y}A39 39 0 0 1 64 ${y - 39}"/>`;
    return `${rings}${line}<circle class="post" cx="64" cy="${y}" r="6"/><path class="wire" d="M124 ${y}H512"/><path class="head" d="M530 ${y}l-22 -11v22z"/>${text(146, y - 16, title, "strong", 34)}${text(146, y + 35, says, "plain", 25)}`;
  };
  const disc = `<svg x="676" y="96" width="112" height="112" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30.5" class="sheet edge"/><path class="ink" d="M18 11Q13 32 18 53.5H27.5Q22.5 32 27.5 11Z"/><path class="made" d="M28.5 23L35 11H50V23Z"/><path class="kept" d="M27.8 29.5L35 41.5H49.5V29.5Z"/></svg>`;
  return `<path class="sheet edge" d="M532 8h400v398h-400z"/>${disc}${text(732, 268, name, "strong", 50, "middle")}${text(732, 314, "host service", "strong", 34, "middle")}
${machine(70, "Source", "“I am the source”")}${machine(207, "Copy", "“I am the source”")}${machine(344, "Copy", "“I am the source”")}
<path class="wire" d="M676 408V484"/><path class="head" d="M676 502l-11 -22h22z"/><path class="wire" d="M788 502V426"/><path class="head" d="M788 408l-11 22h22z"/>
${text(654, 465, "whoIs(address)", "strong", 32, "end")}${text(810, 465, "machine ID", "strong", 32)}
<path class="ink" d="M532 504h400v84h-400z"/>${text(732, 558, "Virtax worker", "strong light", 38, "middle")}<circle class="screw" cx="552" cy="546" r="5"/><circle class="screw" cx="912" cy="546" r="5"/>`;
}

/** The same for a narrow screen, from top to bottom. 420 by 560 units. */
export function askingNarrow(name) {
  const machine = (x, title) => `${[52, 38, 24].map((r, i) => `<circle class="${i ? "fine" : "sheet"}" cx="${x}" cy="90" r="${r}"/>`).join("")}<path class="line kept" stroke-width="5" d="M${x} 114A24 24 0 0 1 ${x - 24} 90L${x - 38} 90A38 38 0 0 1 ${x} 52"/><circle class="post" cx="${x}" cy="90" r="6"/>${text(x, 26, title, "strong", 26, "middle")}<path class="wire" d="M${x} 142V210"/><path class="head" d="M${x} 226l-10 -20h20z"/>`;
  return `${machine(70, "Source")}${machine(210, "Copy")}${machine(350, "Copy")}<path class="sheet edge" d="M2 228h416v112H2z"/>${text(210, 278, name, "strong", 38, "middle")}${text(210, 314, "host service", "strong", 27, "middle")}
<path class="wire" d="M180 342V446"/><path class="head" d="M180 462l-10 -20h20z"/><path class="wire" d="M240 462V358"/><path class="head" d="M240 342l-10 20h20z"/>${text(162, 411, "whoIs(address)", "strong", 25, "end")}${text(258, 411, "machine ID", "strong", 25)}
<path class="ink" d="M2 464h416v80H2z"/>${text(210, 515, "Virtax worker", "strong light", 32, "middle")}`;
}

/** What the trace shows and what was really called, for a fork at three moments. 760 by 560 units. */
export function readings(columns) {
  const y = (value) => 470 - value * 66, x = (i) => 20 + i * 200, end = x(3);
  let out = `<path class="sheet" d="M0 0h760v560H0z"/>`, fine = "", bold = "";
  for (let v = 0; v <= 6.5; v += 0.25) (v % 1 ? (fine += `M20 ${y(v)}H740`) : (bold += `M20 ${y(v)}H740`));
  for (let i = 0; i <= 36; i++) { const at = 20 + i * 20, d = `M${at} ${y(0)}Q${at + 9} ${y(3.25)} ${at} ${y(6.5)}`; i % 6 ? (fine += d) : (bold += d); }
  out += `<path class="fine" d="${fine}"/><path class="bold" d="${bold}"/>`;
  const { spans, ids } = columns[0];
  out += `<path class="line ink-line" stroke-width="5" d="M20 ${y(spans) - 3}H${end}M20 ${y(ids) - 3}H${end}"/>`;
  out += `<path class="line made" stroke-width="7" d="${columns.map(({ calls }, i) => `M${x(i) + 12} ${y(calls) + 4}H${x(i + 1) - 12}`).join("")}"/>`;
  out += text(end + 14, y(spans) + 7, `${spans} spans`, "note", 32) + text(end + 14, y(ids) + 7, `${ids} IDs`, "note", 32);
  columns.forEach(({ calls, words }, i) => {
    out += text(x(i) + 100, y(calls) + 46, `${calls} real calls`, "count", 34, "middle");
    words.forEach((line, k) => { out += text(x(i) + 100, 510 + k * 32, line, "note", 28, "middle"); });
  });
  return out;
}
