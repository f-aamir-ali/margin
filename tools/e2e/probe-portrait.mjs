// Block handles must fit even beside a code block in a narrow pane.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createHarness } from './harness.mjs';

const { dir, launch, fresh, verify, dispose } = createHarness('margin-editing-');
const note = path.join(dir, 'essay.md');
const initial = '# Reverse Chain Rule\n\nA paragraph for testing\n\n~~~js\nconst x = 1;\n~~~\n\nLast line.';
fs.writeFileSync(note, initial);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const active = '.doc-stage[data-visible] ';
async function start() {
  fresh({ slashMenu: true, breaks: false, spellcheck: true, typewriter: true, newNoteKind: 'text' });
  launch([note]);
  for (let n = 0; n < 120; n++) {
    let browser;
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:9333');
      const page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('tauri.localhost'));
      if (page) {
        await verify(page);
        page.setDefaultTimeout(8000);
        await page.waitForSelector(active + '.reader p');
        return { page, browser };
      }
    } catch { /* not started */ }
    await browser?.close();
    await sleep(100);
  }
  throw Error('Failed to start test copy');
}
try {
  const { page, browser } = await start();
  await page.getByRole('radio', { name: 'Edit', exact: true }).click();
  await page.waitForSelector(active + '.ProseMirror:focus');
  const cdp = await page.context().newCDPSession(page);
  for (const width of [1080, 760, 560]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 1280, deviceScaleFactor: 1, mobile: false });
    for (const sidebar of [false, true]) {
      const toggle = page.getByRole('button', { name: sidebar ? 'Show sidebar' : 'Hide sidebar', exact: true });
      if (await toggle.count()) await toggle.click();
      await sleep(450);
      for (const selector of ['h1', '.milkdown-code-block', 'p']) {
        const block = page.locator(active + '.ProseMirror > ' + selector).first();
        const b = await block.boundingBox();
        assert.ok(b, selector);
        await page.mouse.move(b.x + 8, b.y + Math.min(15, b.height / 2));
        await sleep(300);
        const handle = page.locator(active + '.milkdown-block-handle[data-show=true]');
        await handle.waitFor({ timeout: 2000 });
        const result = await handle.evaluate(el => {
          const pane = el.closest('.doc-scroller').getBoundingClientRect();
          const box = el.getBoundingClientRect();
          const hits = [...el.querySelectorAll('.operation-item')].map(child => {
            const r = child.getBoundingClientRect();
            return child.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
          });
          return { left: Math.round(box.left - pane.left), right: box.right, y: box.top, hits };
        });
        console.log(width, sidebar, selector, result);
        assert.ok(result.left >= 0 && result.right <= b.x + 2 && Math.abs(result.y - b.y) < 36);
        assert.deepEqual(result.hits, [true, true]);
      }
    }
  }
  const add = page.locator(active + '.milkdown-block-handle .operation-item').first();
  await add.click({timeout: 3000});
  await page.waitForSelector('.milkdown-slash-menu[data-show=true]', { timeout: 3500 });
  await page.keyboard.press('Escape');
  console.log('PASS portrait handle, plus and block menu');
  await page.keyboard.press('Control+,');
  await page.locator('.settings-nav-item').filter({ hasText: 'About' }).click();
  await page.getByRole('button', { name: 'Check now' }).click();
  await page.getByText('You have the latest version.').waitFor();
  console.log('PASS update controls (isolated test build, network disabled)');
  await browser.close();
} finally {
  dispose();
}
