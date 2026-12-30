// Draws the pictures in the main README from the built page: node site/images.mjs
// It needs Google Chrome. CHROME can name another copy of it.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chart } from "./public/chart.js";

const here = dirname(fileURLToPath(import.meta.url)), docs = join(here, "../docs"), read = (file) => readFileSync(join(here, "public", file), "utf8");
const page = read("index.html"), runs = JSON.parse(/id="runs">(.*?)<\/script>/s.exec(page)[1]);
const figure = (start) => { const found = page.slice(page.indexOf(start)).match(/<svg class="figure[^>]*>(.*?)<\/svg>\s*(?:<svg class="figure narrow|<\/section>)/s); if (!found) throw new Error(`no figure after ${start}`); return found[1]; };
const fonts = read("tokens.css").replace(/url\("(fonts\/[^"]+)"\)/g, (_, file) => `url(data:font/woff2;base64,${readFileSync(join(here, "public", file)).toString("base64")})`);

// Each is 830 px wide, the width of a README on GitHub, at twice the pixels.
const pictures = {
  "images/rollback.png": [610, `<div class="chart" style="position:static;translate:none;margin:0;width:830px;height:610px"><svg viewBox="-540 -512 1130 830"><circle r="500" fill="none" stroke="#0d1b22" stroke-width="5"/>${chart(runs.back, runs.back.end, { k: 1.12 })}</svg></div>`],
  "images/trace.png": [530, `<svg class="figure" viewBox="-20 6 930 594">${figure('id="trace"')}</svg>`],
  "architecture.png": [370, `<svg class="figure" viewBox="-28 -32 1456 649">${figure('id="how"')}</svg>`],
};
const work = mkdtempSync(join(tmpdir(), "pictures-"));
mkdirSync(join(docs, "images"), { recursive: true });
try {
  for (const [name, [height, body]] of Object.entries(pictures)) {
    writeFileSync(join(work, "page.html"), `<!doctype html><meta charset="utf-8"><style>${fonts}${read("page.css").replace(/max-width: \d+px/g, "max-width: 1px")} html, body { background: var(--paper); overflow: hidden; }</style>${body}`);
    execFileSync(process.env.CHROME ?? "google-chrome", ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--force-device-scale-factor=2", `--user-data-dir=${join(work, "profile")}`, `--window-size=830,${height}`, "--virtual-time-budget=2000", `--screenshot=${join(docs, name)}`, `file://${join(work, "page.html")}`], { stdio: "ignore" });
    console.log(`docs/${name}`);
  }
} finally { rmSync(work, { recursive: true, force: true }); }
