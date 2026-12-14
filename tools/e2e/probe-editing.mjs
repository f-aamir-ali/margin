// Desktop regression checks for selection, line breaks, counts and scrolling.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { createHarness } from './harness.mjs';

const { dir, launch, fresh, verify, dispose, kill } = createHarness('margin-editing-');
const note = path.join(dir, 'essay.md');
const long = path.join(dir, 'long.md');
const initial = 'First answer\r\nSecond answer';
fs.writeFileSync(note, initial);
fs.copyFileSync('public/samples/long.md', long);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const active = '.doc-stage[data-visible] ';
async function start() {
  fresh({ breaks: false, spellcheck: true, typewriter: true, newNoteKind: 'text' });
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
async function drag(page, selector) {
  const pane = await page.locator(active + '.doc-scroller').boundingBox();
  const first = await page.locator(active + selector).first().boundingBox();
  await page.mouse.move(pane.x + pane.width - 35, pane.y + pane.height - 35);
  await page.mouse.down();
  await page.mouse.move(first.x - 6, first.y + 3, { steps: 14 });
  await page.mouse.up();
  await sleep(180);
  const chars = await page.locator('.status-chars').innerText();
  console.log(selector, chars);
  assert.match(chars, /^26 of 26 characters/);
}
async function mode(page, name) {
  await page.getByRole('radio', { name, exact: true }).click();
  await page.waitForSelector(active + '[data-mode="' + name.toLowerCase() + '"]');
}
try {
  let { page, browser } = await start();
  assert.equal(await page.locator('.reader p').innerText(), initial.replace('\r\n', '\n'));
  await drag(page, '.reader p');
  await mode(page, 'Edit');
  assert.equal(await page.locator('.ProseMirror p').first().innerText(), initial.replace('\r\n', '\n'));
  await drag(page, '.ProseMirror p');
  await mode(page, 'Source');
  await drag(page, '.cm-line');
  assert.equal(await page.locator('.source .cm-activeLine').count(), 0);
  assert.equal(fs.readFileSync(note, 'utf8'), initial);
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Third answer');
  await page.keyboard.press('Control+/');
  await page.waitForSelector(active + '.ProseMirror:focus');
  assert.match(await page.locator('.ProseMirror').innerText(), /Second answer\nThird answer/);
  await page.keyboard.press('Control+End');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Fourth answer');
  await page.keyboard.press('Control+/');
  await page.waitForSelector(active + '.cm-content:focus');
  await page.keyboard.press('Control+s');
  await page.waitForSelector('.status-save[data-state="saved"]');
  const saved = fs.readFileSync(note, 'utf8');
  console.log('saved', JSON.stringify(saved));
  assert.ok(saved.includes(initial + '\r\nThird answer'));
  assert.match(saved, /Third answer\r\n\r\n<br \/>\r\n\r\nFourth answer/);
  await browser.close();
  kill();
  await sleep(550);
  ({ page, browser } = await start());
  await mode(page, 'Edit');
  const paragraphs = await page.locator(active + '.ProseMirror > p').allTextContents();
  assert.deepEqual(paragraphs.slice(-2), ['', 'Fourth answer']);
  console.log('PASS edit, source, save, reopen, CRLF, repeated Enter and selection');
  await page.keyboard.press('Control+a');
  await page.keyboard.press('Backspace');
  await page.keyboard.press('Control+/');
  await page.waitForSelector(active + '.cm-content:focus');
  assert.equal(await page.locator(active + '.cm-content').textContent(), '');
  console.log('PASS cleared Markdown is empty in Source');
  await page.keyboard.press('Control+n');
  await page.waitForSelector(active + '.cm-content:focus');
  await page.keyboard.type('First answer');
  await page.keyboard.press('Enter');
  await page.keyboard.type('Second answer');
  await drag(page, '.cm-line');
  launch([long]);
  await page.waitForSelector(active + '.reader h1');
  await page.waitForSelector('.reader .code-block code span');
  const counts = await page.evaluate(() => [document.querySelectorAll('.reader h2').length, document.querySelectorAll('[data-highlight-pending]').length]);
  assert.ok(counts.every(n => n > 0), String(counts));
  await page.keyboard.press('Control+f');
  await page.waitForSelector('input:focus');
  await page.keyboard.type('Lexical Analysis');
  await page.keyboard.press('Escape');
  console.log('PASS long file, near-screen highlighting and Find', counts);
  for (const name of ['Read', 'Source']) {
    if (name === 'Source') await mode(page, name);
    await sleep(500);
    const scroller = page.locator(active + '.doc-scroller');
    await scroller.evaluate(pane => { pane.scrollTop = pane.scrollHeight; });
    await sleep(450);
    const pad = await scroller.evaluate(pane => parseFloat(getComputedStyle(pane).paddingBottom));
    assert.ok(pad <= 24, name + ': ' + pad);
    console.log('PASS', name, 'bottom padding', pad);
  }
  await browser.close();
} finally {
  dispose();
}
