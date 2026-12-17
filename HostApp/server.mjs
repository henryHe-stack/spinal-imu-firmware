import { watch } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));
const port = Number.parseInt(process.env.PORT ?? "4173", 10);
const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

const livePreview = process.argv.includes("--live-preview");
let revision = 0;
if (livePreview) {
  let timer;
  const changed = () => { clearTimeout(timer); timer = setTimeout(() => revision++, 600); };
  watch(join(root, "js"), changed);
  watch(root, (_, name) => { if (["index.html", "styles.css"].includes(name)) changed(); });
}

createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
    if (livePreview && pathname === "/__revision") {
      response.writeHead(200, {"Cache-Control": "no-store"}).end(String(revision));
      return;
    }
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
    const resolved = normalize(join(root, relative));
    if (!resolved.startsWith(root)) {
      response.writeHead(403).end("Forbidden");
      return;
    }

    const info = await stat(resolved);
    const target = info.isDirectory() ? join(resolved, "index.html") : resolved;
    const body = await readFile(target);
    response.writeHead(200, {
      "Content-Type": mime[extname(target)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    });
    if (livePreview && extname(target) === ".html") {
      const reload = `<script>setInterval(async()=>{try{if(await (await fetch('/__revision')).text()!=='${revision}')location.reload()}catch{}},1200)</script>`;
      response.end(body.toString().replace("</body>", reload + "</body>"));
    } else response.end(body);
  } catch {
    response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    response.end("Not found");
  }
}).listen(port, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${port}`;
  console.log(`Spinal IMU host app: ${url}`);
  if (process.platform === "win32" && process.argv.includes("--open-browser")) {
    const browser = spawn("explorer.exe", [`${url}/?demo=1`], { stdio: "ignore" });
    browser.on("error", () => console.log(`Open this address in Edge or Chrome: ${url}/?demo=1`));
  }
});
