// Exercise the real menu and Windows picker. Target only the test process's dialog.
import { chromium } from 'playwright-core';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { createHarness } from './harness.mjs';

const { launch, fresh, dir, verify, dispose } = createHarness('margin-picker-');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const file = path.join(dir, 'example.md');
fs.writeFileSync(file, '# From the picker\n\n' + 'Example paragraph.\n\n'.repeat(200));
const picker = `
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class Picker {
  public delegate bool Callback(IntPtr hwnd, IntPtr arg);
  [DllImport("user32")] static extern bool EnumWindows(Callback cb, IntPtr arg);
  [DllImport("user32")] static extern bool EnumChildWindows(IntPtr parent, Callback cb, IntPtr arg);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
  [DllImport("user32")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32", CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr h, int msg, IntPtr a, string s);
  [DllImport("user32")] static extern bool PostMessage(IntPtr h, int msg, IntPtr a, IntPtr b);
  static string Class(IntPtr h) {
    var s = new StringBuilder(256);
    GetClassName(h, s, 256);
    return s.ToString();
  }
  public static string diag = "";
  public static long Choose(int pid, string file) {
    long result = 0;
    EnumWindows((h, arg) => {
      int owner;
      GetWindowThreadProcessId(h, out owner);
      if (owner != pid || Class(h) != "#32770" || !IsWindowVisible(h)) return true;
      diag = "dialog ";
      IntPtr edit = IntPtr.Zero, open = IntPtr.Zero;
      EnumChildWindows(h, (child, unused) => {
        if (IsWindowVisible(child)) {
          if (Class(child) == "Edit" || Class(child) == "Button" || Class(child).Contains("Combo")) diag += Class(child) + "/" + GetDlgCtrlID(child) + " ";
          if (Class(child) == "Edit" && (GetDlgCtrlID(child) == 1148 || GetDlgCtrlID(child) == 1001)) edit = child;
          if (Class(child) == "Button" && GetDlgCtrlID(child) == 1) open = child;
        }
        return true;
      }, IntPtr.Zero);
      if (edit == IntPtr.Zero || open == IntPtr.Zero) return true;
      if (SendMessage(edit, 12, IntPtr.Zero, file) == IntPtr.Zero) return true;
      result = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
      PostMessage(open, 245, IntPtr.Zero, IntPtr.Zero);
      return false;
    }, IntPtr.Zero);
    return result;
  }
}
'@
$until = [DateTime]::UtcNow.AddSeconds(10)
do {
  $start = [Picker]::Choose([int]$env:MARGIN_TEST_PID, $env:MARGIN_TEST_FILE)
  if ($start) { Write-Output $start; exit }
  Start-Sleep -Milliseconds 50
} while ([DateTime]::UtcNow -lt $until)
throw ("No file picker: " + [Picker]::diag)
`;
try {
  fresh({ newNoteKind: 'text' });
  const child = launch([]);
  let browser, page;
  for (let i = 0; i < 100 && !page; i++) {
    await sleep(100);
    try {
      browser ??= await chromium.connectOverCDP('http://127.0.0.1:9333');
      page = browser.contexts().flatMap(c => c.pages()).find(p => p.url().includes('tauri.localhost'));
    } catch { /* starting */ }
  }
  await verify(page);
  await page.waitForSelector('.cm-content:focus');
  await page.getByRole('button', { name: 'Menu', exact: true }).click();
  const choose = promisify(execFile)('powershell.exe', ['-NoProfile', '-Command', picker], {
    windowsHide: true, timeout: 18000,
    env: { ...process.env, MARGIN_TEST_PID: String(child.pid), MARGIN_TEST_FILE: file },
  });
  const [{ stdout }, painted] = await Promise.all([choose, (async () => {
    await page.getByRole('menuitem', { name: /Open file/ }).click();
    await page.waitForFunction(() => document.querySelector('.reader h1')?.textContent.includes('From the picker'), null, { timeout: 17000 });
    return page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve(Date.now()))));
  })()]);
  console.log('PASS Menu > Open file, native picker confirmation to Markdown (ms)', painted - Number(stdout.trim()));
  await browser.close();
} finally {
  dispose();
}
