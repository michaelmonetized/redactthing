#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { run } from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');

const t0 = performance.now();

function readPngDimensions(filePath) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(24);
    const bytes = fs.readSync(fd, buf, 0, 24, 0);
    assert.ok(bytes >= 24, `PNG too small: ${filePath}`);
    assert.equal(buf.toString('hex', 0, 8), '89504e470d0a1a0a', `Invalid PNG header: ${filePath}`);
    assert.equal(buf.toString('ascii', 12, 16), 'IHDR', `Missing IHDR chunk: ${filePath}`);
    return {
      width: buf.readUInt32BE(16),
      height: buf.readUInt32BE(20),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function collectJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function assertExists(relPath, context) {
  const full = path.resolve(SRC, relPath);
  assert.ok(fs.existsSync(full), `Missing file referenced by ${context}: ${relPath}`);
  return full;
}

// 1. Validate manifest.json & referenced assets
const manifestPath = path.join(SRC, 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
assert.equal(manifest.manifest_version, 3, 'manifest_version must be 3');
assert.ok(manifest.name && manifest.version, 'manifest must have name and version');

for (const [sizeKey, iconRel] of Object.entries(manifest.icons || {})) {
  const iconFull = assertExists(iconRel, `manifest.icons["${sizeKey}"]`);
  const expected = Number(sizeKey);
  if (iconFull.endsWith('.png') && Number.isFinite(expected)) {
    const { width, height } = readPngDimensions(iconFull);
    assert.equal(width, expected, `${iconRel} width ${width} !== ${expected}`);
    assert.equal(height, expected, `${iconRel} height ${height} !== ${expected}`);
  }
}

const htmlFiles = [];
if (manifest.action?.default_popup) {
  htmlFiles.push(assertExists(manifest.action.default_popup, 'manifest.action.default_popup'));
}
if (manifest.options_page) {
  htmlFiles.push(assertExists(manifest.options_page, 'manifest.options_page'));
}
if (manifest.background?.service_worker) {
  assertExists(manifest.background.service_worker, 'manifest.background.service_worker');
}
for (const cs of manifest.content_scripts || []) {
  for (const js of cs.js || []) assertExists(js, 'manifest.content_scripts.js');
  for (const css of cs.css || []) assertExists(css, 'manifest.content_scripts.css');
}

// 2. Validate local asset references inside extension HTML pages
const refPattern = /\b(?:src|href)="([^"]+)"/g;
let htmlAssetChecks = 0;
for (const htmlFull of htmlFiles) {
  const html = fs.readFileSync(htmlFull, 'utf8');
  const htmlDir = path.dirname(htmlFull);
  let match;
  while ((match = refPattern.exec(html)) !== null) {
    const ref = match[1];
    if (/^(?:https?:|mailto:|data:|#)/i.test(ref)) continue;
    const resolved = path.resolve(htmlDir, ref);
    assert.ok(fs.existsSync(resolved), `Missing HTML asset ${ref} referenced in ${path.relative(ROOT, htmlFull)}`);
    if (resolved.endsWith('.png')) {
      const dims = readPngDimensions(resolved);
      assert.ok(dims.width <= 512 && dims.height <= 512, `Oversized UI PNG (${dims.width}x${dims.height}): ${ref}`);
    }
    htmlAssetChecks += 1;
  }
}

// 3. In-process JS syntax check for all src/**/*.js
const jsFiles = collectJsFiles(SRC);
for (const jsFile of jsFiles) {
  const code = fs.readFileSync(jsFile, 'utf8');
  new vm.Script(code, { filename: path.relative(ROOT, jsFile) });
}

// 4. Run full behavioral test suite in the same process (no child process spawn)
const stream = run({
  files: [path.join(ROOT, 'test', 'extension.test.mjs')],
  isolation: 'none',
});

let passed = 0;
let failed = 0;
const failures = [];

for await (const event of stream) {
  if (event.type === 'test:pass') passed += 1;
  if (event.type === 'test:fail') {
    failed += 1;
    failures.push({ name: event.data.name, error: event.data.details?.error });
  }
}

const elapsedMs = (performance.now() - t0).toFixed(1);

if (failed > 0) {
  for (const f of failures) {
    console.error(`FAIL: ${f.name}\n`, f.error);
  }
  console.error(`check failed: ${passed} passed, ${failed} failed in ${elapsedMs}ms`);
  process.exit(1);
}

console.log(
  `check ok: ${jsFiles.length} js syntax, manifest v${manifest.manifest_version}, ${htmlAssetChecks} html assets, ${passed} tests passed in ${elapsedMs}ms`
);
