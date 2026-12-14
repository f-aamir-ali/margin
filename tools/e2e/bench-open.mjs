// Release build with tools/e2e/tauri.test.json. Set BENCH_CPU=4 for a slower renderer.
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createHarness } from './harness.mjs';

const { launch, fresh, dir, kill, verify, dispose } = createHarness('margin-open-');
const runs = Number(process.env.BENCH_RUNS ?? 3);
const rate = Number(process.env.BENCH_CPU ?? 1);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const samples = new Map();
function record(name, elapsed) {
  if (!Number.isFinite(elapsed)) throw Error(name);
  if (!samples.has(name)) samples.set(name, []);
  samples.get(name).push(Math.round(elapsed));
}
const ready = {
  text: '.doc-stage[data-visible] .cm-content:focus',
  markdown: '.doc-stage[data-visible] .ProseMirror:focus',
  read: '.doc-stage[data-visible] .reader h1',
};
const files = Array.from({ length: 6 }, (_, i) => {
  const name = 'sample-' + i + '.md';
  const file = path.join(dir, name);
  fs.writeFileSync(file, '# ' + name + '\n\n' + 'Some sample text with a **bold** word.\n\n'.repeat(100));
  return { path: file, name };
});
const long = { path: path.join(dir, 'long.md'), name: 'long.md' };
fs.copyFileSync('public/samples/long.md', long.path);

async function connect() {
  for (let i = 0; i < 250; i++) {
    let browser;
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:9333', { timeout: 1000 });
      const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('tauri.localhost'));
      if (page) {
        await verify(page);
        return { browser, page };
      }
    } catch { /* still starting */ }
    await browser?.close();
    await sleep(20);
  }
  throw Error('Test window did not start');
}

async function cold(kind, args = []) {
  fresh({ newNoteKind: kind === 'markdown' ? kind : 'text', spellcheck: true, typewriter: true });
  const start = Date.now();
  launch(args);
  const { browser, page } = await connect();
  const times = await page.evaluate(async selector => {
    const frame = () => new Promise(r => requestAnimationFrame(r));
    const deadline = performance.now() + 15000;
    while (!document.querySelector(selector) || !performance.getEntriesByName('margin-visible').length) {
      if (performance.now() > deadline) throw Error('Not ready: ' + selector);
      await frame();
    }
    await frame();
    return [performance.timeOrigin + performance.getEntriesByName('margin-visible')[0].startTime,
      performance.timeOrigin + performance.now()];
  }, ready[kind]);
  record(kind + ' show request', times[0] - start);
  record(kind + ' ready (incl. attach)', times[1] - start);
  return { browser, page };
}

async function measure(page, kind, file) {
  const elapsed = await page.evaluate(async ({ selector, file }) => {
    const old = document.querySelector(selector);
    // Supply only the native picker's result. Ownership, IO, decoding, tab creation and
    // rendering run normally. The OS dialog and time choosing a file are excluded.
    const original = window.fetch;
    if (file) {
      const picker = window.__TAURI_INTERNALS__.convertFileSrc('plugin:dialog|open', 'ipc');
      window.fetch = (url, options) => {
        if (url !== picker) return original.call(window, url, options);
        window.fetch = original;
        return Promise.resolve(new Response(JSON.stringify([file]), {
          headers: { 'Tauri-Response': 'ok', 'Content-Type': 'application/json' },
        }));
      };
    }
    const start = performance.now();
    if (file) window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', code: 'KeyO', ctrlKey: true }));
    else document.querySelector('.tab-new').click();
    const frame = () => new Promise(r => requestAnimationFrame(r));
    for (;;) {
      await frame();
      const el = document.querySelector(selector);
      if (el && el !== old) break;
      if (performance.now() - start > 12000) throw Error('Timed out: ' + selector);
    }
    await frame();
    return performance.now() - start;
  }, { selector: ready[kind], file });
  record(file ? (file === long.path ? 'open long' : 'open 4 KB') : 'new ' + kind, elapsed);
  await sleep(250);
}

try {
  for (let i = 0; i < runs; i++) {
    for (const kind of ['read', 'markdown', 'text']) {
      const { page, browser } = await cold(kind, kind === 'read' ? [files[0].path] : []);
      if (i === runs - 1 && kind !== 'read') {
        await sleep(650);
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate });
        for (let n = 0; n < 6; n++) await measure(page, kind);
        if (kind === 'text') {
          for (const file of [...files, long]) await measure(page, 'read', file.path);
        }
      }
      await browser.close();
      kill();
      await sleep(400);
    }
  }
} finally {
  for (const [name, values] of samples) {
    const sorted = [...values].sort((a,b) => a-b);
    console.log(name, 'ms', values.join(', '), 'median', sorted[Math.floor(sorted.length / 2)]);
  }
  dispose();
}
