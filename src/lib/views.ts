import { lazy, type ComponentType } from 'react';
import type { Doc } from './store';
import type { ViewMode } from './settings';

// Keep the first render synchronous when boot or a file read has already loaded this view.
function view<T extends ComponentType<{ doc: Doc }>>(load: () => Promise<T>) {
  let ready: T | undefined;
  let pending: Promise<T> | undefined;
  function preload() {
    return pending ??= load().then(component => ready = component).catch(error => {
      pending = undefined;
      throw error;
    });
  }
  const Lazy = lazy(async () => ({ default: await preload() }));
  return { preload, component: () => ready ?? Lazy };
}

export const sourceView = view(() => import('../components/Source').then(m => m.Source));
export const readView = view(() => import('../components/Reader').then(m => m.Reader));
export type RichEditor = typeof import('../components/Editor').Editor;
let editorLoad: Promise<RichEditor> | undefined;
export let loadedEditor: RichEditor | undefined;

export function preloadEditor(): Promise<RichEditor> {
  return editorLoad ??= import('../components/Editor').then(m => loadedEditor = m.Editor).catch(error => {
    editorLoad = undefined;
    throw error;
  });
}

export function prepareView(mode: ViewMode) {
  if (mode === 'edit') return preloadEditor();
  return mode === 'source' ? sourceView.preload() : readView.preload();
}
