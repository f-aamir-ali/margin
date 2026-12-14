# Margin

Margin is a Windows notepad with a Markdown reader and a live Markdown editor. Open the same file in **Read** for a clean page, **Edit** for formatting as you type, or **Source** for the Markdown text. Plain text, logs, and code open as text.

## Install on Windows

1. Open the [latest release](https://github.com/f-aamir-ali/margin/releases/latest) and download the file ending in `_x64-setup.exe` under **Assets**.
2. Run the installer. It installs for your Windows account. You can open Margin from the Start menu or press **Win+R**, type `note`, and press **Enter**.
3. To open Markdown files in Margin by default, right-click a `.md` file, choose **Open with → Choose another app**, select **Margin**, then choose **Always**.

The installer is for 64-bit Windows PCs with an Intel or AMD processor. It uses Microsoft Edge WebView2, which the installer can download if it is missing. The installer has no Windows Authenticode certificate, so Windows may show an Unknown publisher or SmartScreen warning. A SHA-256 checksum is included on the release page.

### Automatic updates

Install 0.3.2 or later once on each PC. Earlier versions cannot fetch updates themselves. Margin checks the latest stable GitHub release after startup and every six hours while running. It downloads a newer installer in the background, verifies its signature and version, and installs it quietly after the last window closes. The next launch uses the new version. **Settings > About** lets you check immediately or switch off future automatic checks. An offline PC can keep working.

In Read mode, links to local photos, notes, PDFs and other supported files open in the Windows default app for that file type. Keep relative attachments in the same folder structure when moving a note to another computer.

## What you can do

- Switch between reading, live editing, and raw Markdown. Render math with KaTeX, Mermaid diagrams, task lists, tables, footnotes, and highlighted code.
- Open files in tabs, search or replace text, and choose the encoding and line endings.
- See words and characters in the status bar. Select an answer to count it separately. Spaces count and each line ending counts once. Markdown totals include formatting characters.
- Type a single newline in Source to see a line break in Read and Edit. Turn off **Single line breaks** in Markdown settings to join wrapped lines with spaces.
- Export to HTML or use the Windows print dialog to print or save as PDF.
- Close the window and pick up your tabs and saved drafts the next time you open it.

Margin has no account or telemetry. Files and drafts stay on the device. Opening a document with a remote image may fetch that image, and exported HTML can use a remote stylesheet for math. Installing on another PC gives you the app. Bring your Markdown files over separately if you want to read or edit the same notes there. Unsaved drafts are kept in `%APPDATA%\com.faamirali.margin\drafts`.

## Build from source

Use Windows with Node.js 22.12 or later, Rust stable, Microsoft C++ Build Tools with **Desktop development with C++**, and WebView2. The [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) explain how to install them.

```powershell
git clone https://github.com/f-aamir-ali/margin.git
cd margin
npm ci
npm run tauri dev
```

Run `npm run tauri build -- --no-bundle` for a local executable. Official releases use `tools/release/build-windows.ps1` with `TAURI_SIGNING_PRIVATE_KEY` set to the release key path. The script remaps machine paths and writes the x64 installer, signature, `latest.json` and checksum to `release/`. Publish all four files together. Run `npx vitest run` and `cargo test --manifest-path src-tauri/Cargo.toml --locked` for the frontend and core tests.

After changing dependencies, regenerate the installer notices with `python tools/release/generate-notices.py` on Windows.

## Licence

Margin is released under the [MIT License](LICENSE). The bundled dependencies have their own licences in [Third-party notices](THIRD_PARTY_NOTICES.txt). See [Architecture](docs/ARCHITECTURE.md) for the app structure and desktop test commands.
