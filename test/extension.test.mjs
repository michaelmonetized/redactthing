import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createDomEnvironment, flushMicrotasks } from './helpers/dom-harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SRC = path.join(ROOT, 'src');

function appendParagraph(document, text, attrs = {}) {
  const p = document.createElement('p');
  for (const [k, v] of Object.entries(attrs)) {
    p.setAttribute(k, v);
  }
  p.textContent = text;
  document.body.appendChild(p);
  return p;
}

test('foreground.js redacts emails, phone numbers, and custom PII while skipping inputs/textareas/contenteditable', async () => {
  const env = createDomEnvironment({
    initialSync: {
      mode: 'redact',
      email: 'vip@custom.internal',
      pii: '123 worth avenue\nSECRET-TOKEN-42',
    },
  });

  const p1 = appendParagraph(env.document, 'Contact you.are@the-bomb.com or 828-307-3591 today.');
  const p2 = appendParagraph(env.document, 'Address: 123 worth avenue, code SECRET-TOKEN-42, vip@custom.internal.');

  const ta = env.document.createElement('textarea');
  ta.textContent = 'keep@textarea.com 828-555-0000';
  env.document.body.appendChild(ta);

  const editable = env.document.createElement('div');
  editable.setAttribute('contenteditable', 'true');
  editable.textContent = 'editable@example.com';
  env.document.body.appendChild(editable);

  env.loadScript(path.join(SRC, 'foreground.js'));
  await flushMicrotasks();

  const p1Wrapped = p1.querySelectorAll('[data-redactthing-kind]');
  assert.equal(p1Wrapped.length, 2);
  assert.equal(p1Wrapped[0].dataset.redactthingKind, 'email');
  assert.equal(p1Wrapped[0].dataset.redactthingOriginal, 'you.are@the-bomb.com');
  assert.ok(p1Wrapped[0].classList.contains('redactthing-redact'));
  assert.equal(p1Wrapped[1].dataset.redactthingKind, 'pii');
  assert.equal(p1Wrapped[1].dataset.redactthingOriginal.trim(), '828-307-3591');

  const p2Originals = p2.querySelectorAll('[data-redactthing-original]').map((el) => el.dataset.redactthingOriginal);
  assert.deepEqual(p2Originals, ['123 worth avenue', 'SECRET-TOKEN-42', 'vip@custom.internal']);

  // Skipped elements remain untouched
  assert.equal(ta.querySelectorAll('[data-redactthing-kind]').length, 0);
  assert.equal(editable.querySelectorAll('[data-redactthing-kind]').length, 0);
});

test('foreground.js supports mask, blur, hide, and show modes with clean unwrap', async () => {
  const env = createDomEnvironment({
    initialSync: { mode: 'mask', email: '', pii: 'SecretPhrase' },
  });

  const p = appendParagraph(env.document, 'Email alice@example.com and SecretPhrase');
  env.loadScript(path.join(SRC, 'foreground.js'));
  await flushMicrotasks();

  const masked = p.querySelectorAll('[data-redactthing-kind]');
  assert.equal(masked.length, 2);
  assert.equal(masked[0].textContent, 'al***@ex*****.com');
  assert.equal(masked[1].textContent, '************');
  assert.ok(masked[0].classList.contains('redactthing-mask'));

  env.chromeMock.emitStorageChange({ mode: { newValue: 'blur' } });
  const blurred = p.querySelectorAll('[data-redactthing-kind]');
  assert.equal(blurred.length, 2);
  assert.ok(blurred[0].classList.contains('redactthing-blur'));
  assert.equal(blurred[0].textContent, 'alice@example.com');

  env.chromeMock.emitStorageChange({ mode: { newValue: 'hide' } });
  assert.ok(p.querySelector('[data-redactthing-kind]').classList.contains('redactthing-hide'));

  env.chromeMock.emitStorageChange({ mode: { newValue: 'show' } });
  assert.equal(p.querySelectorAll('[data-redactthing-kind]').length, 0);
  assert.equal(p.textContent, 'Email alice@example.com and SecretPhrase');
});

test('foreground.js handles MutationObserver addedNodes, characterData, and redact_now without double wrapping', async () => {
  const env = createDomEnvironment({ initialSync: { mode: 'redact', email: '', pii: '' } });
  const initial = appendParagraph(env.document, 'init@example.com');
  env.loadScript(path.join(SRC, 'foreground.js'));
  await flushMicrotasks();

  assert.equal(initial.querySelectorAll('[data-redactthing-kind]').length, 1);

  // Added element mutation
  const late = appendParagraph(env.document, 'late@example.com');
  await flushMicrotasks();
  assert.equal(late.querySelectorAll('[data-redactthing-kind]').length, 1);
  assert.equal(late.querySelector('[data-redactthing-original]').dataset.redactthingOriginal, 'late@example.com');

  // characterData mutation
  const dyn = appendParagraph(env.document, 'placeholder');
  await flushMicrotasks();
  assert.equal(dyn.querySelectorAll('[data-redactthing-kind]').length, 0);
  dyn.childNodes[0].nodeValue = 'updated@example.com';
  await flushMicrotasks();
  assert.equal(dyn.querySelectorAll('[data-redactthing-kind]').length, 1);

  // Manual redact_now message should not double wrap
  const res = env.chromeMock.sendRuntimeMessage({ action: 'redactthing_redact_now' });
  assert.equal(res && res.success, true);
  assert.equal(env.document.querySelectorAll('[data-redactthing-kind]').length, 3);
});

test('foreground.js reads legacy redactthing storage object fallback', async () => {
  const env = createDomEnvironment({
    initialSync: {
      redactthing: { mode: 'blur', email: '', pii: 'LegacySecret' },
    },
  });
  const p = appendParagraph(env.document, 'Has LegacySecret inside');
  env.loadScript(path.join(SRC, 'foreground.js'));
  await flushMicrotasks();

  const el = p.querySelector('[data-redactthing-kind]');
  assert.ok(el);
  assert.equal(el.dataset.redactthingOriginal, 'LegacySecret');
  assert.ok(el.classList.contains('redactthing-blur'));
});

test('settings.js loads, saves, migrates legacy key, resets, and reacts to storage changes', async () => {
  const env = createDomEnvironment({
    initialSync: {
      redactthing: { mode: 'blur', email: 'a@b.com', pii: 'SSN' },
    },
  });

  const form = env.document.createElement('form');
  form.setAttribute('name', 'redactthing-settings');
  for (const mode of ['redact', 'blur', 'mask', 'hide', 'show']) {
    const radio = env.document.createElement('input');
    radio.setAttribute('type', 'radio');
    radio.setAttribute('name', 'mode');
    radio.setAttribute('value', mode);
    form.appendChild(radio);
  }
  const emailArea = env.document.createElement('textarea');
  emailArea.setAttribute('id', 'email');
  emailArea.setAttribute('name', 'email');
  form.appendChild(emailArea);

  const piiArea = env.document.createElement('textarea');
  piiArea.setAttribute('id', 'pii');
  piiArea.setAttribute('name', 'pii');
  form.appendChild(piiArea);

  const resetBtn = env.document.createElement('button');
  resetBtn.setAttribute('id', 'reset');
  form.appendChild(resetBtn);

  env.document.body.appendChild(form);
  env.loadScript(path.join(SRC, 'settings', 'settings.js'));
  env.document.dispatchEvent({ type: 'DOMContentLoaded' });
  await flushMicrotasks();

  assert.equal(emailArea.value, 'a@b.com');
  assert.equal(piiArea.value, 'SSN');
  assert.equal(form.querySelectorAll('[name="mode"]').find((r) => r.checked).value, 'blur');

  // Submit new settings and verify legacy key removal
  form.querySelectorAll('[name="mode"]').forEach((r) => {
    r.checked = r.value === 'mask';
  });
  emailArea.value = 'new@example.com';
  form.dispatchEvent({ type: 'submit' });
  await flushMicrotasks();

  assert.equal(env.chromeMock.store.mode, 'mask');
  assert.equal(env.chromeMock.store.email, 'new@example.com');
  assert.equal(Object.prototype.hasOwnProperty.call(env.chromeMock.store, 'redactthing'), false);

  // Reset restores defaults
  resetBtn.dispatchEvent({ type: 'click' });
  await flushMicrotasks();
  assert.equal(env.chromeMock.store.mode, 'redact');
  assert.equal(env.chromeMock.store.email, '');
  assert.equal(env.chromeMock.store.pii, '');
});

test('popup.js sends redactthing_redact_now and handles success, no-tab, and lastError states', () => {
  const env = createDomEnvironment({ activeTabs: [{ id: 77 }] });
  const btn = env.document.createElement('button');
  btn.setAttribute('id', 'redactthing-redact-btn');
  btn.textContent = 'Redact Now';
  env.document.body.appendChild(btn);

  env.loadScript(path.join(SRC, 'popup', 'popup.js'));
  env.document.dispatchEvent({ type: 'DOMContentLoaded' });

  // Success path
  btn.dispatchEvent({ type: 'click' });
  assert.equal(btn.textContent, 'Redacted');
  assert.equal(btn.disabled, true);
  assert.equal(env.chromeMock.sentMessages[0].tabId, 77);
  assert.equal(env.chromeMock.sentMessages[0].message.action, 'redactthing_redact_now');
  env.flushTimers();
  assert.equal(btn.textContent, 'Redact Now');
  assert.equal(btn.disabled, false);

  // Error path
  env.chromeMock.setSendMessageError({ message: 'No receiving end' });
  btn.dispatchEvent({ type: 'click' });
  assert.equal(btn.textContent, 'Unavailable');
  env.flushTimers();

  // No active tab path
  env.chromeMock.setSendMessageError(null);
  env.chromeMock.setActiveTabs([]);
  btn.dispatchEvent({ type: 'click' });
  assert.equal(btn.textContent, 'No tab');
  env.flushTimers();
  assert.equal(btn.textContent, 'Redact Now');
});

test('service-worker.js loads service-worker-utils.js cleanly via importScripts', () => {
  const loaded = [];
  const ctx = vm.createContext({
    importScripts(...files) {
      for (const f of files) {
        const full = path.join(SRC, f);
        loaded.push(f);
        vm.runInContext(fs.readFileSync(full, 'utf8'), ctx, { filename: f });
      }
    },
  });
  vm.runInContext(fs.readFileSync(path.join(SRC, 'service-worker.js'), 'utf8'), ctx, {
    filename: 'service-worker.js',
  });
  assert.deepEqual(loaded, ['service-worker-utils.js']);
});
