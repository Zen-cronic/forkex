// Draws the pictures in the main README, and the preview of a shared link, from the built page: node site/images.mjs
// It needs Google Chrome. CHROME can name another copy of it.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chart } from "./public/chart.js";

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, ".."), read = (file) => readFileSync(join(here, "public", file), "utf8");
const page = read("index.html"), runs = JSON.parse(/id="runs">(.*?)<\/script>/s.exec(page)[1]);
const figure = (start) => { const found = page.slice(page.indexOf(start)).match(/<svg class="figure[^>]*>(.*?)<\/svg>\s*(?:<svg class="figure narrow|<\/section>)/s); if (!found) throw new Error(`no figure after ${start}`); return found[1]; };
const fonts = read("tokens.css").replace(/url\("(fonts\/[^"]+)"\)/g, (_, file) => `url(data:font/woff2;base64,${readFileSync(join(here, "public", file)).toString("base64")})`);

// What the page says and draws, once more as pictures: the three in the README, 830 px wide as GitHub shows them, and the preview that a shared link gets.
const whole = '<svg viewBox="-515 -515 1420 1030">', sentence = JSON.parse(readFileSync(join(here, "site.json"), "utf8")).sentence;
const pictures = {
  "docs/images/rollback.png": [830, 602, `<div class="chart" style="position:static;margin:0;width:830px">${whole}${chart(runs.back, runs.back.end, { figures: true })}</svg></div>`],
  "docs/images/trace.png": [830, 530, `<svg class="figure" viewBox="-20 6 930 594">${figure('id="trace"')}</svg>`],
  "docs/architecture.png": [830, 370, `<svg class="figure" viewBox="-28 -32 1456 649">${figure('id="how"')}</svg>`],
  "site/public/preview.png": [1200, 630, `<img src="data:image/svg+xml;base64,${readFileSync(join(here, "public/logo.svg")).toString("base64")}" alt="" style="position:absolute;left:52px;top:52px;width:84px"><h1 style="position:absolute;left:56px;top:178px;width:390px;font-size:58px;line-height:1.06;letter-spacing:-.01em">${sentence}</h1><div class="chart" style="left:448px;top:40px;margin:0;width:760px">${whole}${chart(runs.back, runs.back.end, { k: 1.25, print: false, figures: true })}</svg></div>`],
};
const work = mkdtempSync(join(tmpdir(), "pictures-"));
try {
  for (const [name, [width, height, body]] of Object.entries(pictures)) {
    writeFileSync(join(work, "page.html"), `<!doctype html><meta charset="utf-8"><style>${fonts}${read("page.css").replace(/max-width: \d+px/g, "max-width: 1px")} html, body { overflow: hidden; }</style>${body}`);
    execFileSync(process.env.CHROME ?? "google-chrome", ["--headless=new", "--disable-gpu", "--hide-scrollbars", `--force-device-scale-factor=${name.startsWith("docs/") ? 2 : 1}`, `--user-data-dir=${join(work, "profile")}`, `--window-size=${width},${height}`, "--virtual-time-budget=2000", `--screenshot=${join(root, name)}`, `file://${join(work, "page.html")}`], { stdio: "ignore" });
    console.log(name);
  }
} finally { rmSync(work, { recursive: true, force: true }); }
