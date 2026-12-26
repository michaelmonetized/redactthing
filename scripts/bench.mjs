#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDomEnvironment, flushMicrotasks } from '../test/helpers/dom-harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let runs = 5;
  let script = path.join(ROOT, 'src', 'foreground.js');
  let customPii = '';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--runs' && argv[i + 1]) runs = Math.max(1, Number(argv[++i]));
    else if (argv[i] === '--script' && argv[i + 1]) script = path.resolve(argv[++i]);
    else if (argv[i] === '--pii' && argv[i + 1]) customPii = argv[++i];
  }
  return { runs, script, customPii };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.floor(sorted.length / 2)].toFixed(2));
}

function populateInitialDom(document) {
  for (let i = 0; i < 4000; i += 1) {
    const p = document.createElement('p');
    if (i % 17 === 0) {
      p.textContent = `Contact user${i}@example.com or 828-555-${String(1000 + (i % 9000)).slice(-4)}`;
    } else if (i % 11 === 0) {
      p.textContent = `Plain marketing copy for node ${i} with no identifiers.`;
    } else {
      p.textContent = `Node ${i} lorem ipsum dolor sit amet.`;
    }
    document.body.appendChild(p);
  }
  const late = document.createElement('div');
  late.setAttribute('id', 'late');
  document.body.appendChild(late);
  return late;
}

const { runs, script, customPii } = parseArgs(process.argv.slice(2));
const wallStart = performance.now();
const samples = [];

for (let r = 0; r < runs; r += 1) {
  const env = createDomEnvironment({
    initialSync: { mode: 'redact', email: '', pii: customPii },
  });
  const late = populateInitialDom(env.document);

  const t0 = performance.now();
  env.loadScript(script);
  await flushMicrotasks();
  const firstMs = performance.now() - t0;
  const wrapped = env.document.querySelectorAll('[data-redactthing-kind]').length;

  const t1 = performance.now();
  for (let i = 0; i < 200; i += 1) {
    const p = env.document.createElement('p');
    p.textContent = i % 2 ? `late${i}@example.com` : `late node ${i} no match`;
    late.appendChild(p);
  }
  await flushMicrotasks();
  const batchMs = performance.now() - t1;

  const t2 = performance.now();
  for (let i = 0; i < 40; i += 1) {
    const p = env.document.createElement('p');
    p.textContent = `mut${i}@example.com`;
    env.document.body.appendChild(p);
    await flushMicrotasks(2);
  }
  const mutMs = performance.now() - t2;
  const mutWrapped = env.document.querySelectorAll('[data-redactthing-original]').length;

  samples.push({
    firstMs: Number(firstMs.toFixed(2)),
    batchMs: Number(batchMs.toFixed(2)),
    mutMs: Number(mutMs.toFixed(2)),
    wrapped,
    mutWrapped,
  });
}

console.log(
  JSON.stringify(
    {
      harness: 'in-process-dom',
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
