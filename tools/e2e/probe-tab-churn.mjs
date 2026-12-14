// Rapid tab additions, cancelled closes and repeated clicks while the strip changes width.
import { chromium } from 'playwright-core';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness } from './harness.mjs';

const { launch, fresh, dir, verify, dispose } = createHarness('margin-churn-');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const paths = ['a.md', 'Draft of an exceptionally long university application answer.txt', 'b.md', 'example.log']
  .map(name => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, 'Sample note');
    return file;
  });
try {
  fresh({ newNoteKind: 'text' });
  launch(paths);
  let browser, page;
  for (let i = 0; i < 100 && !page; i++) {
    await sleep(100);
    try {
      browser ??= await chromium.connectOverCDP('http://127.0.0.1:9333');
      page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('tauri.localhost'));
    } catch { /* starting */ }
  }
  await verify(page);
  await page.waitForSelector('.tab:nth-child(4)');
  const cdp = await page.context().newCDPSession(page);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  for (const width of [1180, 760, 560]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height: 700, deviceScaleFactor: 1, mobile: false });
    await sleep(300);
    await page.evaluate(() => {
      const m = window.metrics = { frames: 0, overlaps: 0, arrows: 0, clipped: 0, badActive: 0 };
      function sample() {
        if (window.metrics !== m) return;
        const box = el => el.getBoundingClientRect();
        const strip = box(document.querySelector('.tabs'));
        const tabs = [...document.querySelectorAll('.tabs .tab')].map(box);
        const plus = box(document.querySelector('.tab-new'));
        const right = box(document.querySelector('.titlebar-right'));
        m.frames++;
        if (tabs.some((t, i) => i && t.left < tabs[i-1].right - 0.5) || strip.right > plus.left + 0.5 || plus.right > right.left || right.right > innerWidth + 1) m.overlaps++;
        for (const arrow of document.querySelectorAll('.tabs-nav')) {
          const b = box(arrow);
          if (getComputedStyle(arrow).pointerEvents !== 'none' && b.right > strip.left + 1 && b.left < strip.right - 1) m.arrows++;
        }
        const active = document.querySelectorAll('.tab[aria-selected=true]');
        if (active.length !== 1) m.badActive++;
        const c = document.querySelector('.status-chars');
        if (c && box(c).right > box(document.querySelector('.status-left')).right + 1) m.clipped++;
        requestAnimationFrame(sample);
      }
      sample();
    });
    const count = () => page.locator('.tabs .tab').count();
    const start = await count();
    for (let i = 0; i < 12; i++) await page.keyboard.press('Control+t');
    await sleep(300);
    const visible = () => page.evaluate(() => {
      const strip = document.querySelector('.tabs').getBoundingClientRect();
      const a = document.querySelector('.tab[data-active=true]').getBoundingClientRect();
      return a.left >= strip.left - 1 && a.right <= strip.right + 1;
    });
    const newVisible = await visible();
    for (let i = 0; i < 12; i++) await page.keyboard.press('Control+w');
    for (let i = 1; i <= 4; i++) await page.keyboard.press('Control+' + i);
    await page.keyboard.press('Control+t');
    await page.waitForSelector('.doc-stage[data-visible] .cm-content:focus');
    await page.keyboard.type('retain this');
    await page.locator('.tab[data-active=true] .tab-close').click();
    await page.waitForSelector('[role=alertdialog]');
    await page.keyboard.press('Escape');
    await sleep(250);
    const held = await page.locator('.tabs-hold').count();
    await page.locator('.doc-stage[data-visible] .cm-content').click();
    await page.keyboard.press('Control+a');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Control+w');
    await sleep(250);
    const end = await count();
    const result = await page.evaluate(() => { const value = window.metrics; window.metrics = null; return value; });
    console.log({ width, start, end, held, newVisible, ...result });
    if (!newVisible || end !== start || held || result.overlaps || result.arrows || result.badActive || result.clipped) errors.push('layout at ' + width);
  }
  // Close four tabs with the pointer parked on the first X in the narrowest layout.
  for (let i = 0; i < 5; i++) await page.keyboard.press('Control+t');
  await page.keyboard.press('Control+1');
  await sleep(180);
  const close = page.locator('.tabs .tab-close').first();
  const box = await close.boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  for (let n = 0; n < 4; n++) {
    await page.mouse.click(x, y);
    await sleep(50);
    if (await page.locator('.tabs .tab').count() !== 8 - n) errors.push('fixed close missed on ' + n);
  }
  await page.mouse.move(x, y + 90);
  await sleep(180);
  if (await page.locator('.tabs-hold').count()) errors.push('hold persisted');
  console.log('Fixed-pointer close check', errors);
  if (errors.length) throw Error(errors.join(', '));
  await browser.close();
} finally {
  dispose();
}
