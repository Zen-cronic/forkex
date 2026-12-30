// Serves site/public at http://localhost:5473. It stops if the port is taken.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("./public/", import.meta.url));
const types = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2", ".txt": "text/plain" };
createServer(async (request, response) => {
  const path = normalize(decodeURIComponent(new URL(request.url, "http://localhost").pathname));
  const file = join(root, path.endsWith("/") ? `${path}index.html` : path);
  try { const body = await readFile(file); response.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(body); }
  catch { response.writeHead(404).end("Not found"); }
}).listen(5473, "127.0.0.1", () => console.log("http://localhost:5473"));
