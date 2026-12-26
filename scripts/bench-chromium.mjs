#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let runs = 5;
  let script = path.join(ROOT, 'src', 'foreground.js');
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--runs' && argv[i + 1]) runs = Math.max(1, Number(argv[++i]));
    else if (argv[i] === '--script' && argv[i + 1]) script = path.resolve(argv[++i]);
  }
  return { runs, script };
}

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error('No Chromium/Chrome binary found. Set CHROMIUM_PATH or install chromium.');
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(2));
}

function createCdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();

    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const id = nextId++;
          return new Promise((res, rej) => {
            pending.set(id, { res, rej });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        close() {
          ws.close();
        },
      });
    });

    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message));
        else res(msg.result);
      }
    });

    ws.addEventListener('error', (err) => reject(err));
  });
}

function launchChromium(bin, userDataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      bin,
      [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );

    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`Timed out launching Chromium. stderr:\n${stderr}`));
    }, 15000);

    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ proc, browserWsUrl: m[1] });
      }
    });

    proc.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chromium exited early (${code}). stderr:\n${stderr}`));
    });
  });
}

const { runs, script } = parseArgs(process.argv.slice(2));
const scriptSource = fs.readFileSync(script, 'utf8');
const chromiumBin = findChromium();
const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'redactthing-cdp-'));
const wallStart = performance.now();

let proc;
let client;

try {
  const launched = await launchChromium(chromiumBin, userDataDir);
  proc = launched.proc;
  const port = new URL(launched.browserWsUrl).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  const pageTarget = targets.find((t) => t.type === 'page');
  if (!pageTarget?.webSocketDebuggerUrl) {
    throw new Error('Could not find page target in Chromium DevTools');
  }

  client = await createCdpClient(pageTarget.webSocketDebuggerUrl);
  await client.send('Page.enable');
  await client.send('Runtime.enable');

  const samples = [];
  for (let r = 0; r < runs; r += 1) {
    const { frameTree } = await client.send('Page.getFrameTree');
    const html = `<!doctype html><html><body><div id="root"></div><div id="late"></div></body></html>`;
    await client.send('Page.setDocumentContent', { frameId: frameTree.frame.id, html });

    const expr = `(async () => {
      const root = document.getElementById('root');
      const frag = document.createDocumentFragment();
      for (let i = 0; i < 4000; i++) {
        const p = document.createElement('p');
        if (i % 17 === 0) p.textContent = 'Contact user' + i + '@example.com or 828-555-' + String(1000 + (i % 9000)).slice(-4);
        else if (i % 11 === 0) p.textContent = 'Plain marketing copy for node ' + i + ' with no identifiers.';
        else p.textContent = 'Node ' + i + ' lorem ipsum dolor sit amet.';
        frag.appendChild(p);
      }
      root.appendChild(frag);

      const store = { mode: 'redact', email: '', pii: '' };
      window.chrome = {
        storage: {
          sync: { get: (_keys, cb) => cb(store) },
          onChanged: { addListener() {} },
        },
        runtime: { onMessage: { addListener() {} } },
      };

      const t0 = performance.now();
      const s = document.createElement('script');
      s.textContent = ${JSON.stringify(scriptSource)};
      document.head.appendChild(s);
      await new Promise((res) => setTimeout(res, 0));
      const firstMs = performance.now() - t0;
      const wrapped = document.querySelectorAll('[data-redactthing-kind]').length;

      const t1 = performance.now();
      const late = document.getElementById('late');
      for (let i = 0; i < 200; i++) {
        const p = document.createElement('p');
        p.textContent = i % 2 ? ('late' + i + '@example.com') : ('late node ' + i + ' no match');
        late.appendChild(p);
      }
      await new Promise((res) => setTimeout(res, 0));
      const batchMs = performance.now() - t1;

      const t2 = performance.now();
      for (let i = 0; i < 40; i++) {
        const p = document.createElement('p');
        p.textContent = 'mut' + i + '@example.com';
        document.body.appendChild(p);
        await new Promise((res) => setTimeout(res, 0));
      }
      const mutMs = performance.now() - t2;
      const mutWrapped = document.querySelectorAll('[data-redactthing-original]').length;

      return {
        firstMs: Number(firstMs.toFixed(2)),
        batchMs: Number(batchMs.toFixed(2)),
        mutMs: Number(mutMs.toFixed(2)),
        wrapped,
        mutWrapped,
      };
    })()`;

    const res = await client.send('Runtime.evaluate', {
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Page error: ${res.exceptionDetails.text}`);
    }
    samples.push(res.result.value);
  }

  console.log(
    JSON.stringify(
      {
        harness: 'chromium-cdp-single-browser',
        chromium: chromiumBin,
        script: path.relative(ROOT, script),
        runs,
        medianFirstMs: median(samples.map((s) => s.firstMs)),
        medianBatchMs: median(samples.map((s) => s.batchMs)),
        medianMutMs: median(samples.map((s) => s.mutMs)),
        wrapped: samples[0].wrapped,
        mutWrapped: samples[0].mutWrapped,
        wallMs: Number((performance.now() - wallStart).toFixed(1)),
        samples,
      },
      null,
      2
    )
  );
} finally {
  if (client) client.close();
  if (proc && !proc.killed) proc.kill('SIGTERM');
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
