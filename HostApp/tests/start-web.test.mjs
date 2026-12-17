import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { inspectServer } from "../start-web.cjs";

async function withServer(type, run) {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  const server = createServer((req, res) => {
    if (req.url === "/") res.writeHead(200, { "Content-Type": "text/html" }).end(html);
    else res.writeHead(200, { "Content-Type": type }).end("export const PoseLandmarker = {};");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { await run(`http://127.0.0.1:${server.address().port}/`); }
  finally { await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())); }
}

test("launcher rejects old server with matching HTML but incorrect ES module MIME", async () => {
  await withServer("application/octet-stream", async (url) => {
    assert.deepEqual(await inspectServer(url), { occupied: true, ready: false });
  });
});

test("launcher reuses server only when the local vision module is served as JavaScript", async () => {
  await withServer("text/javascript; charset=utf-8", async (url) => {
    assert.deepEqual(await inspectServer(url), { occupied: true, ready: true });
  });
});
