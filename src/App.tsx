import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { Upload } from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ContextMenu } from './components/ContextMenu';
import { loadedEditor, preloadEditor, sourceView, readView, type RichEditor } from './lib/views';
import { ScrollTop } from './components/ScrollTop';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { Titlebar } from './components/Titlebar';
import { Toasts } from './components/Toasts';
import { Welcome } from './components/Welcome';
import { Button, SPRING, TooltipLayer } from './components/ui/controls';
import { handleShortcut, requestQuit, runCommand } from './lib/commands';
import { appWindow, checkUpdate, emitToAll, emitToWindow, onFileChanged, onFilesDropped, onOpenFiles, onWindowEvent, windowLabel } from './lib/platform';
import { activeTheme, applySettings, isDarkTheme, useSettings, type ViewMode } from './lib/settings';
import { activeDoc, adoption, canAutosave, displayName, flushAll, flushEditors, isDirty, useApp, viewMode, type Doc } from './lib/store';
import { attachSounds, play } from './lib/sound';
import { countWords, formLength } from './lib/stats';
import { toast } from './lib/toast';
import { useUi } from './lib/ui';
import { useView } from './lib/viewSync';
import { useFocusTrap } from './lib/focusTrap';

const FindBar = lazy(() => import('./components/FindBar').then(m => ({ default: m.FindBar })));
const Palette = lazy(() => import('./components/Palette').then(m => ({ default: m.Palette })));
const SettingsPanel = lazy(() => import('./components/Settings').then(m => ({ default: m.SettingsPanel })));

export default function App() {
  const doc = useApp(activeDoc);
  const sidebarOpen = useApp((s) => s.sidebarOpen);
  const focusMode = useApp((s) => s.focusMode);
  const zoom = useApp((s) => s.zoom);
  const settings = useSettings((s) => s.settings);
  const systemDark = useSettings((s) => s.systemDark);
  const palette = useUi((s) => s.palette);
  const settingsOpen = useUi((s) => s.settings);
  const find = useUi((s) => s.find);
  const lightbox = useUi((s) => s.lightbox);
  const dropHover = useUi((s) => s.dropHover);
  const confirmClose = useUi((s) => s.confirmClose);

  // Settings → CSS variables.
  useEffect(() => {
    applySettings(settings, systemDark);
    document.documentElement.dataset.sidebar = settings.sidebarSide;
    void appWindow.setTheme(isDarkTheme(activeTheme(settings, systemDark)));
  }, [settings, systemDark]);

  useEffect(() => {
    document.documentElement.style.setProperty('--zoom', String(zoom));
  }, [zoom]);

  useEffect(() => (settings.sounds ? attachSounds() : undefined), [settings.sounds]);
  const overlayOpen = palette || !!settingsOpen;
  useEffect(() => {
    if (overlayOpen && useSettings.getState().settings.sounds) play('open');
  }, [overlayOpen]);

  useEffect(() => {
    void appWindow.setTitle(doc ? `${isDirty(doc) ? '• ' : ''}${displayName(doc)} - Margin` : 'Margin');
  }, [doc && displayName(doc), doc && isDirty(doc)]); // eslint-disable-line react-hooks/exhaustive-deps

  // Never wait on GitHub in the startup path. An offline check is silent.
  useEffect(() => {
    if (!settings.autoUpdate || windowLabel !== 'main' || import.meta.env.DEV) return;
    let stopped = false;
    let timer: number;
    const check = async () => {
      const version = await checkUpdate().catch(() => null);
      if (stopped) return;
      if (version) toast.info('Margin ' + version + ' is ready', 'It will install after you close all Margin windows.');
      else timer = window.setTimeout(check, 6 * 60 * 60 * 1000);
    };
    timer = window.setTimeout(check, 12_000);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [settings.autoUpdate]);

  // Global keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (handleShortcut(e)) return;
      // Keys that mean something to a web browser but nothing here (reload, caret browsing, history…).
      const browserOnly =
        e.key === 'F5' || e.key === 'F7' || e.key === 'F3' || e.key === 'F12' ||
        ((e.ctrlKey || e.metaKey) && !e.altKey && ['r', 'g', 'j', 'u', 'd', 'l'].includes(e.key.toLowerCase())) ||
        (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'));
      if (browserOnly && !import.meta.env.DEV) {
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape') {
        const ui = useUi.getState();
        if (ui.lightbox) ui.setLightbox(null);
        else if (ui.palette) ui.close('palette');
        else if (ui.confirmClose) ui.setConfirmClose(null);
        else if (ui.settings) ui.close('settings');
        else if (ui.find) ui.close('find');
        else if (useApp.getState().focusMode) runCommand('view.focus');
        else return;
        e.preventDefault();
      }
    };
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      const app = useApp.getState();
      app.setZoom(app.zoom + (e.deltaY < 0 ? 0.05 : -0.05));
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('wheel', onWheel);
    };
  }, []);

  // Outside world: files opened from Explorer, dropped, or changed on disk.
  useEffect(() => {
    const offs: (() => void)[] = [];
    let alive = true;
    const keep = (p: Promise<() => void>) => void p.then((off) => (alive ? offs.push(off) : off()));
    // An empty list is a second launch with nothing to open (Win+R `note`): give a blank note.
    keep(onOpenFiles((paths) => (paths.length ? void useApp.getState().openPaths(paths) : useApp.getState().newDocIfNeeded())));
    keep(onFileChanged((c) => void useApp.getState().handleExternalChange(c.path, c.kind)));
    // Other windows: a tab dropped on this window's tab bar, a request to hand a tab on, a file
    // that is open here, and settings changed elsewhere.
    keep(onWindowEvent<{ id: string; clientX: number }>('adopt-tab', ({ id, clientX }) => {
      void useApp.getState().adoptDoc(id, tabIndexAt(clientX)).then(() => appWindow.show());
    }));
    keep(onWindowEvent<{ target: string; clientX: number; nonce: string }>('transfer-out', (msg) => void transferOut(msg)));
    keep(onWindowEvent<string>('activate-path', (path) => useApp.getState().activatePath(path)));
    keep(onWindowEvent<null>('take-focus', () => void appWindow.show()));
    keep(onWindowEvent<string>('settings-changed', (from) => {
      if (from !== windowLabel) void useSettings.getState().reload();
    }));
    keep(
      onFilesDropped(
        (paths) => void useApp.getState().openPaths(paths),
        (over) => useUi.getState().setDropHover(over),
      ),
    );
    keep(
      appWindow.onCloseRequested((prevent) => {
        prevent();
        void requestQuit();
      }),
    );
    // Hot exit: unsaved text is on disk within a second anyway; these make it immediate.
    const flush = () => void flushAll().catch((err) => console.warn('Could not flush the session', err));
    const onVisibility = () => document.visibilityState === 'hidden' && flush();
    window.addEventListener('blur', flush);
    window.addEventListener('pagehide', flush);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      offs.forEach((off) => off());
      window.removeEventListener('blur', flush);
      window.removeEventListener('pagehide', flush);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  // Auto-save after a pause in typing is per document and lives in the store, so tabs in the
  // background are saved too. Saving when the window loses focus is handled here.
  useEffect(() => {
    if (settings.autoSave !== 'blur') return;
    const onBlur = () => {
      flushEditors();
      const app = useApp.getState();
      for (const d of app.docs) if (canAutosave(d)) void app.save(d.id);
    };
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [settings.autoSave]);

  // The selection word count shown in the status bar (reading and editing modes).
  useEffect(() => {
    const onSel = () => {
      // CodeMirror's DOM contains only visible lines. Its state reports the full selection.
      if (document.querySelector('.doc-stage[data-visible] .source .cm-focused')) return;
      const sel = document.getSelection();
      const inDoc = sel?.anchorNode && document.querySelector('.doc-stage[data-visible]')?.contains(sel.anchorNode);
      const text = inDoc && sel && !sel.isCollapsed ? sel.toString() : '';
      const words = text ? countWords(text) : 0;
      const chars = formLength(text);
      const view = useView.getState();
      if (view.selectionWords !== words || view.selectionChars !== chars) {
        view.set({ selectionWords: words, selectionChars: chars });
      }
    };
    document.addEventListener('selectionchange', onSel);
    return () => document.removeEventListener('selectionchange', onSel);
  }, []);

  const chromeHidden = focusMode;

  return (
    <MotionConfig reducedMotion={settings.motion === 'reduced' ? 'always' : 'user'}>
      <div className="app" data-focus={focusMode || undefined}>
        <AnimatePresence initial={false}>
          {!chromeHidden && (
            <motion.div key="titlebar" className="titlebar-shell" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={SPRING}>
              <Titlebar />
            </motion.div>
          )}
        </AnimatePresence>

        <div className="workspace">
          <AnimatePresence initial={false}>{sidebarOpen && !chromeHidden && <Sidebar key="sidebar" />}</AnimatePresence>

          <main className="doc-view tile">
            {settings.showProgress && doc && viewMode(doc) !== 'source' && <ProgressLine />}
            <Suspense fallback={null}>
              <AnimatePresence>{find && doc && <FindBar key={`find-${doc.id}-${viewMode(doc)}`} doc={doc} />}</AnimatePresence>
            </Suspense>
            {doc ? <DocumentStage key={`${doc.id}-${doc.kind}`} doc={doc} /> : <div className="doc-stage"><Welcome /></div>}
            {doc && <ScrollTop docId={doc.id} />}
          </main>
        </div>

        <AnimatePresence initial={false}>
          {settings.showStatusBar && !chromeHidden && (
            <motion.div key="status" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={SPRING} style={{ overflow: 'hidden', flex: 'none' }}>
              <StatusBar key={doc?.id} doc={doc} />
            </motion.div>
          )}
        </AnimatePresence>

        <AnimatePresence>
          {palette && <Suspense key="palette" fallback={null}><Palette /></Suspense>}
          {settingsOpen && <Suspense key="settings" fallback={null}><SettingsPanel /></Suspense>}
          {lightbox && <Lightbox key="lightbox" />}
          {confirmClose && <ConfirmClose key="confirm" />}
          {dropHover && <DropOverlay key="drop" />}
        </AnimatePresence>
        <ContextMenu />
        <Toasts />
        <TooltipLayer />
      </div>
    </MotionConfig>
  );
}

/** Where a tab dropped at `clientX` goes in this window's tab bar: before the first tab whose middle is right of it. */
function tabIndexAt(clientX: number): number {
  const tabs = [...document.querySelectorAll<HTMLElement>('.tabs [role="tab"]')];
  const i = tabs.findIndex((t) => {
    const r = t.getBoundingClientRect();
    return clientX < r.left + r.width / 2;
  });
  return i < 0 ? tabs.length : i;
}

/**
 * A torn-off window was dropped on another window's tab bar: hand every tab over, then close.
 * Answers with an acknowledgement so the window that ran the drag stops asking.
 */
let transferring = false;
async function transferOut({ target, clientX, nonce }: { target: string; clientX: number; nonce: string }) {
  void emitToAll('transfer-ack', nonce);
  if (transferring) return;
  transferring = true;
  try {
    await adoption;
    const app = useApp.getState();
    let offset = 0;
    for (const d of [...app.docs]) {
      if (await app.detachDoc(d.id)) {
        await emitToWindow(target, 'adopt-tab', { id: d.id, clientX: clientX + offset });
        offset += 1;
      }
    }
    if (!useApp.getState().docs.length) {
      await flushAll().catch(() => undefined);
      await appWindow.destroy();
    }
  } finally {
    transferring = false;
  }
}

function DocumentStage({ doc }: { doc: Doc }) {
  const [Source] = useState(sourceView.component);
  const [Reader] = useState(readView.component);
  const mode = viewMode(doc);
  const [lastMode, setLastMode] = useState<ViewMode | null>(mode === 'edit' ? null : mode);
  const [prepared, setPrepared] = useState<{ revision: number; Editor: RichEditor } | undefined>(() =>
    mode === 'edit' && loadedEditor ? { revision: doc.rev, Editor: loadedEditor } : undefined);
  const [ready, setReady] = useState<number>();
  const Editor = prepared?.revision === doc.rev ? prepared.Editor : undefined;
  const editing = mode === 'edit';
  const editorReady = ready === doc.rev;
  const waiting = editing && !editorReady;
  const visible = waiting ? (lastMode === 'edit' ? null : lastMode) : mode;

  useLayoutEffect(() => {
    if (!waiting) setLastMode(mode);
  }, [mode, waiting]);

  const fallback = lastMode === 'read' ? 'read' : 'source';
  const onEditorError = useCallback(() => {
    const app = useApp.getState();
    if (app.docs.some((d) => d.id === doc.id && d.mode === 'edit' && d.rev === doc.rev)) {
      app.setMode(doc.id, fallback);
    }
  }, [doc.id, doc.rev, fallback]);

  // Start loading immediately. The outgoing view remains visible while the editor parses.
  useEffect(() => {
    if (!waiting || Editor) return;
    let alive = true;
    void preloadEditor().then((Editor) => {
      if (alive) setPrepared({ revision: doc.rev, Editor });
    }).catch(() => {
      if (!alive) return;
      toast.error("Couldn't load Edit");
      onEditorError();
    });
    return () => { alive = false; };
  }, [doc.rev, Editor, onEditorError, waiting]);

  return (
    <>
      {visible === 'read' && <div className="doc-stage" data-visible inert={waiting}>
        <Suspense fallback={<div className="editor-loading" role="status">Opening document…</div>}><Reader doc={doc} /></Suspense>
      </div>}
      {visible === 'source' && (
        <div className="doc-stage" data-visible inert={waiting}>
          <Suspense fallback={<div className="editor-loading" role="status">Opening Source…</div>}>
            <Source doc={doc} />
          </Suspense>
        </div>
      )}
      {Editor && (editing || editorReady) && (
        <div className="doc-stage" hidden={!editing} data-preparing={waiting || undefined}
          data-visible={visible === 'edit' || undefined} inert={visible !== 'edit'}>
          <Editor key={doc.rev} doc={doc} active={visible === 'edit'} onPreparing={() => setReady(undefined)}
            onReady={() => setReady(doc.rev)} onError={onEditorError} />
        </div>
      )}
      {waiting && <div className="editor-loading" role="status">Opening Edit…</div>}
    </>
  );
}

function ProgressLine() {
  const progress = useView((s) => s.progress);
  return (
    <div className="progress" aria-hidden>
      <div className="progress-fill" style={{ transform: `scaleX(${progress})` }} />
    </div>
  );
}

function Lightbox() {
  const lightbox = useUi((s) => s.lightbox);
  const close = () => useUi.getState().setLightbox(null);
  if (!lightbox) return null;
  return (
    <motion.div className="overlay lightbox" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.14 } }} onClick={close}>
      <motion.img
        src={lightbox.src}
        alt={lightbox.alt}
        onError={() => {
          if (useUi.getState().lightbox !== lightbox) return;
          close();
          toast.error("Couldn't load the image", lightbox.alt || undefined);
        }}
        initial={{ scale: 0.9, opacity: 0 }}
        animate={{ scale: 1, opacity: 1 }}
        exit={{ scale: 0.95, opacity: 0, transition: { duration: 0.14 } }}
        transition={SPRING}
      />
      {lightbox.alt && <p className="lightbox-caption">{lightbox.alt}</p>}
    </motion.div>
  );
}

function DropOverlay() {
  return (
    <motion.div className="overlay drop" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.12 } }}>
      <motion.div className="drop-card" initial={{ scale: 0.94 }} animate={{ scale: 1 }} exit={{ scale: 0.97 }} transition={SPRING}>
        <span className="drop-icon">
          <Upload size={22} />
        </span>
        <p>Drop to open</p>
      </motion.div>
    </motion.div>
  );
}

function ConfirmClose() {
  const req = useUi((s) => s.confirmClose);
  const docs = useApp((s) => s.docs);
  const saveRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useFocusTrap(dialogRef, saveRef);
  if (!req) return null;
  const targets = docs.filter((d) => req.ids.includes(d.id));
  const done = () => useUi.getState().setConfirmClose(null);

  const finish = async (save: boolean) => {
    const app = useApp.getState();
    for (const d of targets) {
      if (save && isDirty(d) && !(await app.save(d.id))) return done(); // save cancelled or failed: keep everything open
    }
    done();
    targets.forEach((d) => app.closeDoc(d.id));
  };

  const one = targets.length === 1;
  return (
    <motion.div className="overlay" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0, transition: { duration: 0.12 } }} onMouseDown={(e) => e.target === e.currentTarget && done()}>
      <motion.div
        ref={dialogRef}
        className="dialog popover"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-close-title"
        initial={{ opacity: 0, y: 14, scale: 0.96 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, scale: 0.98, transition: { duration: 0.12 } }}
        transition={SPRING}
      >
        <h2 id="confirm-close-title">{one ? `Save ${displayName(targets[0])}?` : `Save changes to ${targets.length} notes?`}</h2>
        <p>
          {one ? (targets[0].path ? 'This tab has edits that are not in the file yet.' : 'This note is not in a file yet.') : targets.map(displayName).join(', ')}{' '}
          <span className="dialog-hint">If you close without saving, Ctrl+Shift+T brings it back.</span>
        </p>
        <div className="dialog-actions">
          <Button variant="ghost" onClick={done}>
            Cancel
          </Button>
          <Button variant="soft" onClick={() => void finish(false)}>
            Don't save
          </Button>
          <Button variant="solid" ref={saveRef} onClick={() => void finish(true)}>
            Save
          </Button>
        </div>
      </motion.div>
    </motion.div>
  );
}
