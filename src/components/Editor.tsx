import { syntaxHighlighting } from '@codemirror/language';
import { Crepe } from '@milkdown/crepe';
import { editorViewCtx, remarkStringifyOptionsCtx, serializerCtx } from '@milkdown/kit/core';
import { Fragment, Slice, type Node as ProseNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey, Selection, TextSelection } from '@milkdown/kit/prose/state';
import { hardbreakSchema } from '@milkdown/kit/preset/commonmark';
import { trailingConfig } from '@milkdown/kit/plugin/trailing';
import { closeHistory } from '@milkdown/kit/prose/history';
import { Decoration, DecorationSet, type EditorView } from '@milkdown/kit/prose/view';
import { $prose } from '@milkdown/kit/utils';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { attachSmoothCaret, selectionCaretRect } from '../lib/caret';
import { clampToColumn, followPointer, onScrollbar } from '../lib/blankSelection';
import { cmHighlight, cmTheme } from '../lib/cmTheme';
import { configureMarkSerialisers, extraMarks } from '../lib/editorMarks';
import { fromEditor, splitFrontMatter, toEditor } from '../lib/editorText';
import { diagramsSettled, enhance } from '../lib/enhance';
import { clipboardPlainText, plainTextLines } from '../lib/paste';
import {
  assetUrl,
  asDataUrl,
  dirName,
  isTauri,
  joinPath,
  localReferencePath,
  writeBinary,
} from '../lib/platform';
import { activeTheme, isDarkTheme, useSettings } from '../lib/settings';
import { liveEditors, useApp, type Doc } from '../lib/store';
import { toast } from '../lib/toast';
import { focusIsElsewhere } from '../lib/ui';
import { useViewSync } from '../lib/viewSync';

/** Dims every block except the one holding the caret (the "focus paragraph" setting). */
const activeBlockKey = new PluginKey('mdv-active-block');
const activeBlock = $prose(
  () =>
    new Plugin({
      key: activeBlockKey,
      props: {
        decorations(state) {
          if (!useSettings.getState().settings.focusParagraph) return null;
          const { $from } = state.selection;
          if ($from.depth < 1) return null;
          const start = $from.before(1);
          const node = state.doc.nodeAt(start);
          if (!node) return null;
          return DecorationSet.create(state.doc, [Decoration.node(start, start + node.nodeSize, { class: 'is-active-block' })]);
        },
      },
    }),
);

/** Styles a quote that starts with [!NOTE], [!TIP]… as the callout it becomes in Reading mode. */
const ALERT_MARK = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i;
const alertBlocks = $prose(
  () =>
    new Plugin({
      key: new PluginKey('mdv-alerts'),
      props: {
        decorations(state) {
          const found: Decoration[] = [];
          state.doc.descendants((node, pos) => {
            if (node.type.name !== 'blockquote') return node.isBlock && !node.isTextblock;
            const m = ALERT_MARK.exec(node.firstChild?.textContent ?? '');
            if (m) found.push(Decoration.node(pos, pos + node.nodeSize, { class: `markdown-alert markdown-alert-${m[1].toLowerCase()}` }));
            return true;
          });
          return found.length ? DecorationSet.create(state.doc, found) : null;
        },
      },
    }),
);

/** How close to the pane's edge the caret is put when a scroll brings it back into view. */
const CARET_EDGE = 24;

/**
 * Scrolls only when the caret leaves the visible part of the pane, and then by the least that brings it back to
 * CARET_EDGE from the edge. ProseMirror's default scrolls as soon as the caret's line touches an edge, so Enter
 * or a wrapped line at the bottom of the screen jumped the whole page.
 */
const caretScroll = $prose(
  () =>
    new Plugin({
      key: new PluginKey('mdv-caret-scroll'),
      props: {
        // Commit boundary navigation synchronously. Browser selectionchange can
        // otherwise arrive after the next Enter when switching straight from Source.
        handleKeyDown(view, event) {
          if (!event.ctrlKey || event.altKey || event.isComposing || (event.key !== 'Home' && event.key !== 'End')) return false;
          if ((event.target as Element)?.closest('.cm-editor')) return false;
          const { doc, selection, tr } = view.state;
          const end = event.key === 'End' ? Selection.atEnd(doc) : Selection.atStart(doc);
          const next = event.shiftKey ? TextSelection.between(selection.$anchor, end.$head) : end;
          view.dispatch(tr.setSelection(next).scrollIntoView());
          return true;
        },
        handleScrollToSelection(view) {
          const scroller = view.dom.closest<HTMLElement>('.doc-scroller');
          if (!scroller) return false;
          const caret = selectionCaretRect() ?? view.coordsAtPos(view.state.selection.head, 1);
          const box = scroller.getBoundingClientRect();
          // Layout pixels versus screen pixels: the two differ under page zoom.
          const scale = scroller.offsetWidth ? box.width / scroller.offsetWidth : 1;
          const top = box.top + scroller.clientTop * scale;
          const bottom = top + scroller.clientHeight * scale;
          const edge = CARET_EDGE * scale;
          let move = 0;
          if (caret.bottom > bottom) move = caret.bottom - (bottom - edge);
          else if (caret.top < top) move = caret.top - (top + edge);
          if (move) scroller.scrollTop += move / scale;
          return true;
        },
      },
    }),
);

/**
 * A line whose block type changes, such as a paragraph typed into a heading, quote or list ("# ", "> ", "- "),
 * settles in with a short fade. Enter and typing keep the type, so they never trigger it and existing text stays put.
 */
const blockTypeSnap = $prose(
  () =>
    new Plugin({
      key: new PluginKey('mdv-block-snap'),
      view: () => ({
        update(view, prev) {
          if (view.state.doc.eq(prev.doc) || useSettings.getState().settings.motion !== 'full') return;
          const now = view.state.selection.$from;
          const was = prev.selection.$from;
          if (now.depth < 1 || was.depth < 1 || now.index(0) !== was.index(0) || now.node(1).type === was.node(1).type) return;
          const el = view.nodeDOM(now.before(1));
          if (el instanceof HTMLElement) {
            el.animate(
              [
                { opacity: 0.35, transform: 'translateY(4px)' },
                { opacity: 1, transform: 'none' },
              ],
              { duration: 280, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
            );
          }
        },
      }),
    }),
);

/**
 * Pasted text arrives as plain text: no marks, links or headings from HTML, and no Markdown parsing, so `*x*` stays
 * literal. Each line becomes a paragraph of unmarked text, in one transaction. Files such as images go to Crepe's
 * uploader, and inside a code block the text goes in as it is.
 */
function pastePlain(view: EditorView, event: ClipboardEvent): boolean {
  const data = event.clipboardData;
  if (!data || data.files.length) return false;
  const text = clipboardPlainText(data.getData('text/plain'), data.getData('text/html'));
  if (!text) return false;
  const { state } = view;
  const { schema } = state;
  // A paste starts its own undo step, so Ctrl+Z takes back the paste and nothing typed before it.
  const tr = closeHistory(state.tr);
  if (state.selection.$from.parent.type.spec.code) {
    tr.replaceSelectionWith(schema.text(text.replace(/\r\n?/g, '\n')), false);
  } else {
    const paragraphs = plainTextLines(text).map((line) => schema.nodes.paragraph.create(null, schema.text(line)));
    // Open at both ends: the first line joins the text at the caret and the last one the text after it.
    if (paragraphs.length) tr.replaceSelection(new Slice(Fragment.from(paragraphs), 1, 1));
  }
  event.preventDefault();
  // Whitespace-only text is consumed as "nothing to paste" rather than handed to the Markdown parser.
  if (tr.docChanged) view.dispatch(tr.scrollIntoView().setMeta('paste', true).setMeta('uiEvent', 'paste'));
  return true;
}

const plainPaste = $prose(
  () =>
    new Plugin({
      key: new PluginKey('mdv-plain-paste'),
      props: {
        // handleDOMEvents rather than handlePaste: Milkdown's clipboard plugin answers handlePaste first, and it would
        // parse the HTML and the plain text as Markdown. ProseMirror offers a paste to handleDOMEvents before that.
        handleDOMEvents: {
          paste: (view, event) => pastePlain(view, event as ClipboardEvent),
        },
      },
    }),
);

export function Editor({ doc, active, onPreparing, onReady, onError }: {
  doc: Doc;
  active: boolean;
  onPreparing: () => void;
  onReady: () => void;
  onError: () => void;
}) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(0);
  const crepeRef = useRef<Crepe | null>(null);
  const s = useSettings((st) => st.settings);
  const systemDark = useSettings((st) => st.systemDark);
  const dark = isDarkTheme(activeTheme(s, systemDark));
  const docRef = useRef(doc);
  docRef.current = doc;
  const callbacks = useRef({ onPreparing, onReady, onError });
  callbacks.current = { onPreparing, onReady, onError };

  // Build the editor. It is rebuilt only when the text changes from outside (reload, source edits)
  // or when a setting that shapes the editor itself changes.
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    callbacks.current.onPreparing();
    // An obsolete async create/destroy must only touch its own mount point.
    const editorRoot = document.createElement('div');
    host.append(editorRoot);
    const original = docRef.current.content;
    const originalLf = original.replace(/\r\n|\r/g, '\n');
    const eol = docRef.current.eol;
    // The same front matter rule as Read, so both modes agree on where the document starts.
    const { raw: frontMatter, body: rest } = splitFrontMatter(originalLf);
    const body = toEditor(rest);
    let disposed = false;
    let baseline: ProseNode | null = null;
    let baselineMarkdown: string | undefined;

    const saveImage = async (file: File): Promise<string> => {
      const d = docRef.current;
      try {
        if (!isTauri || !d.path) return await asDataUrl(file);
        const folder = useSettings.getState().settings.imageFolder.trim();
        const ext = (/\.([a-z0-9]+)$/i.exec(file.name)?.[1] ?? 'png').toLowerCase();
        const stem = file.name.replace(/\.[^.]+$/, '').replace(/[^\w-]+/g, '-').slice(0, 50) || 'image';
        const name = `${stem}-${crypto.randomUUID().slice(0, 12)}.${ext}`;
        const dir = folder ? joinPath(dirName(d.path), folder) : dirName(d.path);
        await writeBinary(joinPath(dir, name), new Uint8Array(await file.arrayBuffer()));
        return folder ? `${folder}/${name}` : name;
      } catch (err) {
        toast.error("Couldn't save the image", String(err instanceof Error ? err.message : err));
        throw err;
      }
    };

    const crepe = new Crepe({
      root: editorRoot,
      defaultValue: body,
      features: {
        [Crepe.Feature.TopBar]: false,
        [Crepe.Feature.AI]: false,
        [Crepe.Feature.BlockEdit]: s.slashMenu,
        [Crepe.Feature.Toolbar]: s.selectionToolbar,
        [Crepe.Feature.Latex]: s.math,
      },
      featureConfigs: {
        [Crepe.Feature.BlockEdit]: { blockHandle: { getOffset: () => 6 } },
        [Crepe.Feature.Placeholder]: { text: 'Start writing, or type / for blocks', mode: 'doc' },
        // Our own gliding caret replaces the library's drawn one.
        [Crepe.Feature.Cursor]: { virtual: false, color: 'var(--accent)', width: 2 },
        [Crepe.Feature.ImageBlock]: {
          onUpload: saveImage,
          inlineOnUpload: saveImage,
          blockOnUpload: saveImage,
          proxyDomURL: (url: string) => {
            const path = docRef.current.path;
            const local = isTauri ? localReferencePath(url, path ? dirName(path) : '') : null;
            return local ? assetUrl(local) : url;
          },
        },
        [Crepe.Feature.CodeMirror]: {
          onCopy: () => toast.success('Copied'),
          theme: [cmTheme, syntaxHighlighting(cmHighlight)],
          // Math and diagrams show their result; the source opens when you click Edit on the block.
          previewOnlyByDefault: true,
          previewLabel: '',
          renderPreview: (language, content, applyPreview) => {
            if ((language ?? '').toLowerCase() !== 'mermaid' || !content.trim() || !useSettings.getState().settings.diagrams) return null;
            // Mermaid measures text, so it has to draw inside the document: render off-screen, then hand the result over.
            const holder = document.createElement('div');
            holder.className = 'prose';
            holder.style.cssText = 'position:fixed;left:-99999px;top:0;width:720px;visibility:hidden';
            const block = document.createElement('div');
            block.className = 'mermaid-block';
            block.dataset.source = content;
            holder.appendChild(block);
            document.body.appendChild(holder);
            const cleanup = enhance(holder, { theme: dark ? 'dark' : 'light' });
            // Settles once the diagram has rendered or failed, or once enhance() is cleaned up first.
            void diagramsSettled(holder).then(() => {
              cleanup();
              holder.remove();
              if (!disposed) applyPreview(block);
            });
            return undefined;
          },
        },
      },
    });

    crepe.editor.config((ctx) => {
      ctx.update(remarkStringifyOptionsCtx, (prev) => ({
        ...prev,
        bullet: '-' as const,
        bulletOther: '*' as const,
        emphasis: '*' as const,
        strong: '*' as const,
        rule: '-' as const,
        fences: true,
        listItemIndent: 'one' as const,
        incrementListMarker: true,
      }));
      configureMarkSerialisers(ctx);
      // Milkdown uses a space for a soft break. Change only its DOM, so a single
      // newline stays a single newline when the document is edited or saved.
      if (s.preserveLineBreaks) {
        ctx.update(hardbreakSchema.key, base => context => ({
          ...base(context),
          toDOM: node => ['br', { 'data-type': 'hardbreak', 'data-is-inline': String(node.attrs.isInline) }],
        }));
      }
      // An empty line is added after the last block only when you couldn't otherwise type after it
      // (code, tables, math, images). After a list or quote it was a phantom line the Down key reached.
      ctx.update(trailingConfig.key, (prev) => ({
        ...prev,
        shouldAppend: (last: ProseNode | null) => !!last && /code|table|math|image|hr|html|diagram/i.test(last.type.name),
      }));
    });
    crepe.editor.use(activeBlock).use(alertBlocks).use(extraMarks).use(caretScroll).use(blockTypeSnap).use(plainPaste);

    // Delay serialisation until there is an actual edit, including the untouched baseline.
    // Edits reach the store after a short pause in typing, and at least once a second while
    // typing never pauses, so the draft on disk is never more than about three seconds behind.
    let unsent = false;
    let unsentSince = 0;
    let warned = false;
    let reportTimer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(reportTimer);
      if (disposed || !unsent || baseline === null) return;
      const app = useApp.getState();
      if (!app.docs.some((d) => d.id === doc.id && d.rev === doc.rev)) {
        unsent = false;
        return;
      }
      const untouched = baseline;
      let next: string;
      try {
        next = crepe.editor.action((ctx) => {
          const current = ctx.get(editorViewCtx).state.doc;
          if (current.eq(untouched)) return original;
          const serialize = ctx.get(serializerCtx);
          baselineMarkdown ??= serialize(untouched);
          const markdown = serialize(current);
          if (markdown === baselineMarkdown) return original;
          // A completely cleared note has one empty paragraph. The editor also
          // inserts a caret landing spot after a final non-text block.
          const last = current.lastChild;
          const empty = last?.type.name === 'paragraph' && !last.content.size;
          if (empty && current.childCount === 1) return frontMatter.replace(/\n/g, eol);
          const trailing = empty && /code|table|math|image|hr|html|diagram/i.test(current.child(current.childCount - 2).type.name);
          const body = trailing && !rest.trimEnd().endsWith('<br />')
            ? markdown.replace(/\n\n<br \/>\n?$/, '\n') : markdown;
          return (frontMatter + fromEditor(body)).replace(/\n/g, eol);
        });
      } catch (err) {
        // The edit stays marked unsent, so the next keystroke or flush tries again.
        console.error('Could not turn the edit into markdown', err);
        if (!warned) {
          warned = true;
          toast.error("Edit couldn't turn this change into Markdown", 'Undo it (Ctrl+Z), or switch to Source to keep typing safely.');
        }
        return;
      }
      unsent = false;
      unsentSince = 0;
      app.setContent(doc.id, next, true);
    };
    const trackEdits = $prose(
      () =>
        new Plugin({
          key: new PluginKey('mdv-unsent'),
          view: () => ({
            update(view, prev) {
              if (baseline === null || view.state.doc.eq(prev.doc)) return;
              const now = Date.now();
              if (!unsent) unsentSince = now;
              unsent = true;
              clearTimeout(reportTimer);
              reportTimer = setTimeout(flush, now - unsentSince >= 1000 ? 0 : 200);
            },
          }),
        }),
    );
    crepe.editor.use(trackEdits);
    liveEditors.add(flush);

    void crepe.create().then(() => {
      if (disposed) return;
      baseline = crepe.editor.action((ctx) => ctx.get(editorViewCtx).state.doc);
      crepeRef.current = crepe;
      crepe.setReadonly(docRef.current.readonly);
      const pm = editorRoot.querySelector<HTMLElement>('.ProseMirror');
      if (pm) {
        pm.spellcheck = s.spellcheck;
      }
      if (import.meta.env.DEV) {
        (window as unknown as Record<string, unknown>).__mdvEditor = () => frontMatter + fromEditor(crepe.getMarkdown());
      }
      setReady((n) => n + 1);
      callbacks.current.onReady();
    }).catch((error) => {
      if (disposed) return;
      toast.error("Couldn't open Edit", String(error instanceof Error ? error.message : error));
      callbacks.current.onError();
    });

    return () => {
      // Switching tabs or modes right after typing: hand the last keystrokes over first.
      flush();
      liveEditors.delete(flush);
      disposed = true;
      if (crepeRef.current === crepe) crepeRef.current = null;
      void crepe.destroy();
      editorRoot.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id, doc.rev, s.slashMenu, s.selectionToolbar, s.math, s.spellcheck, s.diagrams, s.preserveLineBreaks, dark]);

  useViewSync(doc, scrollerRef, hostRef, ready, active);

  // Like Notepad: a press on the empty page below the text puts the caret at the very end, and a press in the side
  // margin puts it on the nearest line. Dragging from either one selects across lines, past the edge of the pane too.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!active || !ready || !scroller) return;
    let stopDrag = () => {};
    const onDown = (e: MouseEvent) => {
      if (e.button !== 0 || e.shiftKey || e.detail > 1 || onScrollbar(e, scroller)) return;
      const host = hostRef.current;
      const pm = host?.querySelector<HTMLElement>('.ProseMirror');
      const crepe = crepeRef.current;
      if (!host || !pm || !crepe) return;
      const target = e.target as Element;
      const last = pm.lastElementChild as HTMLElement | null;
      const below = !last || e.clientY > last.getBoundingClientRect().bottom;
      const inMargin = target === scroller || target === host || target === pm;
      if (!(below && (inMargin || pm.contains(target))) && !inMargin) return;
      e.preventDefault();
      e.stopPropagation();
      stopDrag();
      crepe.editor.action((ctx) => {
        const view = ctx.get(editorViewCtx);
        const column = pm.getBoundingClientRect();
        // The caret a pointer at (x, y) gives: the end below the last line, else the nearest text position on its line.
        const pick = (x: number, y: number): number => {
          const { doc } = view.state;
          if (!last || y > last.getBoundingClientRect().bottom) return TextSelection.near(doc.resolve(doc.content.size), -1).head;
          const hit = view.posAtCoords({ left: clampToColumn(x, column), top: y });
          return TextSelection.near(doc.resolve(hit ? hit.pos : 0)).head;
        };
        const anchor = pick(e.clientX, e.clientY);
        view.focus();
        view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor)).scrollIntoView());
        stopDrag = followPointer(scroller, (x, y) => {
          const head = pick(x, y);
          const sel = view.state.selection;
          if (head !== sel.head || anchor !== sel.anchor) {
            view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, anchor, head)));
          }
        });
      });
    };
    scroller.addEventListener('mousedown', onDown, true);
    return () => {
      stopDrag();
      scroller.removeEventListener('mousedown', onDown, true);
    };
  }, [active, ready]);

  useEffect(() => {
    if (!active || !ready || !s.smoothCaret || !scrollerRef.current) return;
    const pm = hostRef.current?.querySelector<HTMLElement>('.ProseMirror');
    if (pm) return attachSmoothCaret(scrollerRef.current, pm);
  }, [active, ready, s.smoothCaret]);

  // Entering Editing mode means you want to type: place the caret, without scrolling the page.
  useLayoutEffect(() => {
    if (!active || !ready || doc.readonly) return;
    if (focusIsElsewhere()) return;
    const scroller = scrollerRef.current;
    const top = scroller?.scrollTop ?? 0;
    crepeRef.current?.editor.action((ctx) => ctx.get(editorViewCtx).focus());
    if (scroller) scroller.scrollTop = top;
  }, [active, ready, doc.readonly]);

  // Typewriter scrolling: keep the line being typed at a fixed height.
  useEffect(() => {
    if (!active || !s.typewriter) return;
    const scroller = scrollerRef.current;
    if (!scroller) return;
    let raf = 0;
    const recentre = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        const sel = document.getSelection();
        if (!sel?.rangeCount || !sel.isCollapsed || !hostRef.current?.contains(sel.anchorNode)) return;
        const range = sel.getRangeAt(0);
        const rect = range.getClientRects()[0] ?? (sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement)?.getBoundingClientRect();
        if (!rect) return;
        const box = scroller.getBoundingClientRect();
        const delta = rect.top - (box.top + box.height * 0.42);
        if (Math.abs(delta) > 6) scroller.scrollBy({ top: delta, behavior: 'smooth' });
      });
    };
    const host = hostRef.current;
    host?.addEventListener('keyup', recentre);
    host?.addEventListener('input', recentre);
    return () => {
      cancelAnimationFrame(raf);
      host?.removeEventListener('keyup', recentre);
      host?.removeEventListener('input', recentre);
    };
  }, [active, s.typewriter, ready]);

  return (
    <div
      className="doc-scroller"
      ref={scrollerRef}
      data-mode="edit"
      data-handles={s.slashMenu || undefined}
    >
      <div className="prose editor" ref={hostRef} data-ready={ready > 0 || undefined} />
    </div>
  );
}
