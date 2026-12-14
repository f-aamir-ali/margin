import { AnimatePresence } from 'motion/react';
import {
  BookOpen,
  ClipboardPaste,
  Copy,
  ExternalLink,
  FolderOpen,
  Link2,
  PencilLine,
  Printer,
  Scissors,
  Search,
  TextSelect,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { moveTabToNewWindow, requestClose, requestCloseTabs, runCommand } from '../lib/commands';
import { isTauri, onContextRoute, openExternal, revealInExplorer, spellCheck, type Spelling } from '../lib/platform';
import { useSettings } from '../lib/settings';
import { activeDoc, useApp } from '../lib/store';
import { matchCase, wordAt, type WordAt } from '../lib/spelling';
import { toast } from '../lib/toast';
import { Menu, type MenuItem } from './ui/controls';

interface Open {
  x: number;
  y: number;
  items: MenuItem[];
}

/** A right-click on a text field, waiting for the desktop side (and any spelling answer) before its menu opens. */
interface Waiting {
  id: number;
  x: number;
  y: number;
  items: MenuItem[];
  word: WordAt | null;
  timer: ReturnType<typeof setTimeout>;
}

/** The menu for these items at (x, y), moved in so it stays on screen. */
function placed(x: number, y: number, items: MenuItem[]): Open {
  const height = items.length * 32 + items.filter((i) => i.separatorBefore).length * 11 + 12;
  return {
    x: Math.max(8, Math.min(x, window.innerWidth - 252)),
    y: Math.max(8, Math.min(y, window.innerHeight - height - 8)),
    items,
  };
}

/** Where a menu opens: the pointer, or for the keyboard (Shift+F10, the Menu key) the caret. */
function anchorOf(e: MouseEvent): { x: number; y: number } {
  if (e.clientX || e.clientY) return { x: e.clientX, y: e.clientY };
  const selection = document.getSelection();
  const rect = selection?.rangeCount ? selection.getRangeAt(0).getBoundingClientRect() : null;
  if (rect && (rect.width || rect.height)) return { x: rect.left, y: rect.bottom };
  const box = (e.target as HTMLElement).getBoundingClientRect();
  return { x: box.left + 12, y: box.top + 12 };
}

/** The suggestions for a misspelled word, to go first in the menu. */
function spellingItems(word: WordAt, spelling: Spelling): MenuItem[] {
  if (!spelling.misspelled) return [];
  if (!spelling.suggestions.length) {
    return [{ id: 'spell-none', label: 'No spelling suggestions', disabled: true, run: () => undefined }];
  }
  return spelling.suggestions.map((suggestion, i) => {
    const text = matchCase(word.word, suggestion);
    return { id: `spell-${i}`, label: text, run: () => word.replace(text) };
  });
}

/** The spelling items, a rule, then the editing items. */
function withSpelling(items: MenuItem[], spelling: MenuItem[]): MenuItem[] {
  if (!spelling.length) return items;
  return [...spelling, ...items.map((item, i) => (i === 0 ? { ...item, separatorBefore: true } : item))];
}

/** The menu for a waiting right-click with these items, or none when there is nothing to show. */
function openFor(waiting: Waiting, items: MenuItem[]): Open | null {
  return items.length ? placed(waiting.x, waiting.y, items) : null;
}

const copyText = async (text: string, done = 'Copied') => {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(done);
  } catch {
    toast.error("Couldn't copy");
  }
};

/** Replaces the browser's right-click menu with one that fits what was clicked. */
export function ContextMenu() {
  const [open, setOpen] = useState<Open | null>(null);

  useEffect(() => {
    // In a text field the desktop side decides, through WebView2. A right-click on a misspelled word
    // gets this menu with the spelling suggestions (WebView2 doesn't give suggestions to a page, so
    // the desktop side asks Windows' spell checker). Only when there is no spell checker does the
    // native menu show. The menu is built now and opened when the answer arrives.
    let waiting: Waiting | null = null;
    let seq = 0;
    const show = (open: Open | null) => {
      if (waiting) clearTimeout(waiting.timer);
      waiting = null;
      setOpen(open);
    };
    const onContext = (e: MouseEvent) => {
      // A menu that is still fading out can sit under the pointer: look through it to what was clicked.
      let target = e.target as HTMLElement;
      if (target.closest('[role="menu"]')) {
        const under = document.elementsFromPoint(e.clientX, e.clientY).find((el) => !el.closest('[role="menu"]'));
        if (under instanceof HTMLElement) target = under;
      }
      const items = build(target);
      const field = target.closest<HTMLElement>('[contenteditable="true"], textarea, input');
      const spelling = isTauri && field?.spellcheck &&
        useSettings.getState().settings.spellcheck;
      const at = anchorOf(e);
      if (!spelling) {
        e.preventDefault();
        return show(items.length ? placed(at.x, at.y, items) : null);
      }
      setOpen(null);
      if (waiting) clearTimeout(waiting.timer);
      const id = ++seq;
      // Initializing the Windows dictionary can take longer than the WebView2
      // event timeout. Even the fallback should ask for the clicked word.
      const timer = setTimeout(() => {
        if (waiting?.id === id) void showSuggestions(waiting, false);
      }, 350);
      waiting = { id, x: at.x, y: at.y, items, word: wordAt(target, e.clientX, e.clientY), timer };
    };
    const showSuggestions = async (mine: Waiting, flagged: boolean) => {
      const answer = mine.word ? await spellCheck(mine.word.word) : null;
      if (waiting !== mine) return;
      const spelled = mine.word && (flagged || answer?.misspelled)
        ? spellingItems(mine.word, answer ?? { misspelled: true, suggestions: [] })
        : [];
      show(openFor(mine, withSpelling(mine.items, spelled)));
    };
    let offRoute: (() => void) | undefined;
    let alive = true;
    void onContextRoute((route) => {
      if (!waiting) return;
      clearTimeout(waiting.timer);
      if (route.native) waiting = null;
      else void showSuggestions(waiting, route.spelling);
    }).then((off) => (alive ? (offRoute = off) : off()));
    const close = () => show(null);
    window.addEventListener('contextmenu', onContext);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('wheel', close, { passive: true });
    return () => {
      alive = false;
      offRoute?.();
      if (waiting) clearTimeout(waiting.timer);
      waiting = null;
      window.removeEventListener('contextmenu', onContext);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('wheel', close);
    };
  }, []);

  return (
    <AnimatePresence>
      {open && (
        <Menu
          key={`${open.x}-${open.y}`}
          items={open.items}
          onClose={() => setOpen(null)}
          align="left"
          style={{ position: 'fixed', left: open.x, top: open.y, right: 'auto', zIndex: 180 }}
        />
      )}
    </AnimatePresence>
  );
}

function build(target: HTMLElement): MenuItem[] {
  const app = useApp.getState();
  const doc = activeDoc(app);

  // A tab
  const tabEl = target.closest<HTMLElement>('.tab');
  if (tabEl) {
    const index = Array.from(tabEl.parentElement?.querySelectorAll('.tab') ?? []).indexOf(tabEl);
    const d = app.docs[index];
    if (!d) return [];
    const others = app.docs.filter((x) => x.id !== d.id);
    const right = app.docs.slice(index + 1);
    return [
      { id: 'close', label: 'Close', icon: <X size={15} />, keys: 'Ctrl+W', run: () => requestClose(d.id) },
      { id: 'others', label: 'Close others', disabled: !others.length, run: () => requestCloseTabs(others.map((x) => x.id)) },
      { id: 'right', label: 'Close tabs to the right', disabled: !right.length, run: () => requestCloseTabs(right.map((x) => x.id)) },
      ...(isTauri ? [{ id: 'window', label: 'Move to new window', disabled: !others.length, separatorBefore: true, run: () => void moveTabToNewWindow(d.id) }] : []),
      { id: 'path', label: 'Copy path', icon: <Copy size={15} />, disabled: !d.path, separatorBefore: true, run: () => void copyText(d.path ?? '', 'Path copied') },
      { id: 'reveal', label: 'Show in File Explorer', icon: <FolderOpen size={15} />, disabled: !d.path, run: () => void (d.path && revealInExplorer(d.path)) },
    ];
  }

  // Text fields anywhere, and the two editors
  const field = target.closest<HTMLElement>('input, textarea, [contenteditable="true"]');
  const selection = document.getSelection()?.toString() ?? '';
  if (field) {
    const input = field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement ? field : null;
    const hasSel = input ? input.selectionStart !== input.selectionEnd : selection.length > 0;
    const items: MenuItem[] = [
      { id: 'cut', label: 'Cut', icon: <Scissors size={15} />, keys: 'Ctrl+X', disabled: !hasSel, run: () => void document.execCommand('cut') },
      { id: 'copy', label: 'Copy', icon: <Copy size={15} />, keys: 'Ctrl+C', disabled: !hasSel, run: () => void document.execCommand('copy') },
      {
        id: 'paste',
        label: 'Paste',
        icon: <ClipboardPaste size={15} />,
        keys: 'Ctrl+V',
        run: () => {
          field.focus();
          void navigator.clipboard
            .readText()
            .then((text) => text && document.execCommand('insertText', false, text))
            .catch(() => toast.info('Press Ctrl+V to paste'));
        },
      },
      {
        id: 'all',
        label: 'Select all',
        icon: <TextSelect size={15} />,
        keys: 'Ctrl+A',
        separatorBefore: true,
        run: () => {
          field.focus();
          if (input) input.select();
          else document.execCommand('selectAll');
        },
      },
    ];
    if (doc && field.closest('.doc-view')) {
      items.push(
        { id: 'find', label: 'Find', icon: <Search size={15} />, keys: 'Ctrl+F', separatorBefore: true, run: () => runCommand('go.find') },
        { id: 'read', label: 'Switch to reading', icon: <BookOpen size={15} />, keys: 'Ctrl+E', run: () => runCommand('mode.read') },
      );
    }
    return items;
  }

  // The page in Reading mode
  if (doc && target.closest('.doc-view')) {
    const link = target.closest<HTMLAnchorElement>('.prose a[href]');
    const href = link?.getAttribute('href') ?? '';
    const img = target.closest<HTMLImageElement>('.prose img');
    const code = target.closest<HTMLElement>('.prose pre');
    const items: MenuItem[] = [];
    if (selection) items.push({ id: 'copy', label: 'Copy', icon: <Copy size={15} />, keys: 'Ctrl+C', run: () => void copyText(selection) });
    if (link && /^(https?:|mailto:)/i.test(href)) {
      items.push(
        { id: 'open', label: 'Open link', icon: <ExternalLink size={15} />, run: () => void openExternal(href) },
        { id: 'copylink', label: 'Copy link', icon: <Link2 size={15} />, run: () => void copyText(href, 'Link copied') },
      );
    }
    if (img) items.push({ id: 'img', label: 'Copy image address', icon: <Link2 size={15} />, run: () => void copyText(img.getAttribute('src') ?? '', 'Address copied') });
    if (code) items.push({ id: 'code', label: 'Copy code block', icon: <Copy size={15} />, run: () => void copyText(code.innerText) });
    items.push(
      {
        id: 'all',
        label: 'Select all',
        icon: <TextSelect size={15} />,
        keys: 'Ctrl+A',
        separatorBefore: items.length > 0,
        run: () => {
          const prose = document.querySelector('.doc-view .prose');
          if (prose) document.getSelection()?.selectAllChildren(prose);
        },
      },
      { id: 'md', label: 'Copy as markdown', run: () => runCommand('export.copyMd') },
      { id: 'edit', label: 'Edit this document', icon: <PencilLine size={15} />, keys: 'Ctrl+E', separatorBefore: true, run: () => runCommand('mode.edit') },
      { id: 'find', label: 'Find', icon: <Search size={15} />, keys: 'Ctrl+F', run: () => runCommand('go.find') },
      { id: 'print', label: 'Print or save as PDF…', icon: <Printer size={15} />, keys: 'Ctrl+P', run: () => runCommand('export.pdf') },
    );
    return items;
  }

  return [];
}
