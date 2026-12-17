const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

function request(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (data) => { body += data; });
      res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'] || '', body }));
      res.on('error', () => resolve(null));
    });
    req.setTimeout(800, () => req.destroy());
    req.on('error', () => resolve(null));
  });
}

async function inspectServer(url) {
  const page = await request(url);
  if (!page) return { occupied: false, ready: false };
  if (page.status !== 200 || page.body !== fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8'))
    return { occupied: true, ready: false };
  // Old processes can serve the new HTML while retaining the old MIME table.
  // A matching page alone does not mean ES modules can actually load.
  const module = await request(new URL('vendor/tasks-vision/vision_bundle.mjs', url));
  return { occupied: true, ready: module?.status === 200 && /^(?:text|application)\/javascript\b/i.test(module.type) };
}

async function main() {
  let url;
  for (let port = 4173; port <= 4183; port++) {
    const candidate = `http://127.0.0.1:${port}/`;
    const existing = await inspectServer(candidate);
    if (existing.ready) { url = candidate; break; }
    // Preserve existing sessions and other applications; use an available port.
    if (existing.occupied) continue;
    const server = spawn(process.execPath, [path.join(__dirname, 'server.mjs')], {
      cwd: __dirname, env: { ...process.env, PORT: String(port) },
      detached: true, windowsHide: true, stdio: 'ignore',
    });
    server.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
    server.unref();
    for (let attempt = 0; attempt < 30; attempt++) {
      if ((await inspectServer(candidate)).ready) { url = candidate; break; }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (url) break;
  }
  if (!url) throw new Error('Local server did not start on ports 4173–4183.');
  const edge = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft/Edge/Application/msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft/Edge/Application/msedge.exe'),
  ].find((file) => fs.existsSync(file));
  if (!edge) throw new Error('Microsoft Edge was not found. Open ' + url + ' in Chrome or Edge.');
  const browser = spawn(edge, [url], { detached: true, stdio: 'ignore' });
  browser.on('error', (error) => { console.error(error.message); process.exitCode = 1; });
  browser.unref();
  console.log('IMU web workstation: ' + url);
}

module.exports = { inspectServer };
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
