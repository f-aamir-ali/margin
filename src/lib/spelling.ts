/**
 * Spelling suggestions for the right-click menu. The desktop side (Windows' own spell checker, which
 * runs on this PC) gives the replacements; the word is replaced in the editor the click landed in,
 * as one edit, so undo works. Nothing is sent over the network.
 */
import { sourceApi } from './sourceApi';

/** The replacement in the case of the word it replaces: TEH → THE, Teh → The, teh → the. */
export function matchCase(original: string, suggestion: string): string {
  if (original.length > 1 && original === original.toUpperCase() && original !== original.toLowerCase()) {
    return suggestion.toUpperCase();
  }
  const first = original.charAt(0);
  if (first !== first.toLowerCase()) {
    return suggestion.charAt(0).toUpperCase() + suggestion.slice(1);
  }
  return suggestion;
}

const LETTER_MARK_OR_DIGIT = /[\p{L}\p{M}\p{N}]/u;
const APOSTROPHE = /['’]/;
const LETTER = /\p{L}/u;

function isWordChar(c: string | undefined): boolean {
  return c !== undefined && (LETTER_MARK_OR_DIGIT.test(c) || APOSTROPHE.test(c));
}

/**
 * The word touching offset `at` in `text`, as [start, end], or null when there is none. An apostrophe
 * inside a word stays (don't); one at the edge does not.
 */
export function wordSpan(text: string, at: number): [number, number] | null {
  let start = Math.max(0, Math.min(at, text.length));
  let end = start;
  while (start > 0 && isWordChar(text[start - 1])) start--;
  while (end < text.length && isWordChar(text[end])) end++;
  while (start < end && APOSTROPHE.test(text[start])) start++;
  while (end > start && APOSTROPHE.test(text[end - 1])) end--;
  return start < end && LETTER.test(text.slice(start, end)) ? [start, end] : null;
}

/** A word that may be misspelled, and how to replace it in the editor it is in. */
export interface WordAt {
  word: string;
  /** Replaces the word with `text`. Does nothing if the text under it has changed since the click. */
  replace: (text: string) => void;
}

type PointCaret = {
  caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

/**
 * The word under the pointer at (x, y), or at the caret when there is no pointer position (the
 * keyboard menu). Works in the Markdown source editor, the WYSIWYG editor and text fields.
 */
export function wordAt(target: HTMLElement, x: number, y: number): WordAt | null {
  const content = target.closest<HTMLElement>('.cm-content');
  if (content) return codeMirrorWord(content, x, y);
  const field = target.closest<HTMLElement>('input, textarea');
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) return fieldWord(field);
  const editable = target.closest<HTMLElement>('[contenteditable="true"]');
  return editable ? editableWord(editable, x, y) : null;
}

/** The Markdown source editor (CodeMirror): the edit goes through the editor, so its undo history keeps it. */
function codeMirrorWord(content: HTMLElement, x: number, y: number): WordAt | null {
  const view = sourceApi.view;
  if (!view || view.contentDOM !== content || view.state.readOnly) return null;
  const at = (x || y ? view.posAtCoords({ x, y }) : view.state.selection.main.head);
  if (at === null) return null;
  const line = view.state.doc.lineAt(at);
  const span = wordSpan(line.text, at - line.from);
  if (!span) return null;
  const from = line.from + span[0];
  const to = line.from + span[1];
  const word = line.text.slice(span[0], span[1]);
  return {
    word,
    replace: (text) => {
      if (view !== sourceApi.view || view.state.readOnly || view.state.sliceDoc(from, to) !== word) return;
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor: from + text.length } });
      view.focus();
    },
  };
}

/** Text inputs and text areas: the word at the caret, which a right-click places. */
function fieldWord(field: HTMLInputElement | HTMLTextAreaElement): WordAt | null {
  const span = wordSpan(field.value, field.selectionStart ?? 0);
  if (!span) return null;
  const [from, to] = span;
  const word = field.value.slice(from, to);
  return {
    word,
    replace: (text) => {
      if (field.value.slice(from, to) !== word) return;
      field.focus();
      field.setSelectionRange(from, to);
      document.execCommand('insertText', false, text);
    },
  };
}

/** The WYSIWYG editor (ProseMirror) and other rich text: the word is selected, then typed over. */
function editableWord(root: HTMLElement, x: number, y: number): WordAt | null {
  const at = x || y ? caretAt(x, y) : selectionCaret();
  if (!at || !(at.node instanceof Text) || !root.contains(at.node)) return null;
  const node = at.node;
  const span = wordSpan(node.data, at.offset);
  if (!span) return null;
  const [from, to] = span;
  const word = node.data.slice(from, to);
  return {
    word,
    replace: (text) => {
      if (!node.isConnected || node.data.slice(from, to) !== word) return;
      root.focus();
      const range = document.createRange();
      range.setStart(node, from);
      range.setEnd(node, to);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      document.execCommand('insertText', false, text);
    },
  };
}

/** Where a pointer position falls in the text. */
function caretAt(x: number, y: number): { node: Node; offset: number } | null {
  const doc = document as unknown as PointCaret;
  const position = doc.caretPositionFromPoint?.(x, y);
  if (position) return { node: position.offsetNode, offset: position.offset };
  const range = doc.caretRangeFromPoint?.(x, y);
  return range ? { node: range.startContainer, offset: range.startOffset } : null;
}

/** The collapsed selection (the caret), for a menu opened from the keyboard. */
function selectionCaret(): { node: Node; offset: number } | null {
  const selection = document.getSelection();
  if (!selection?.isCollapsed || !selection.anchorNode) return null;
  return { node: selection.anchorNode, offset: selection.anchorOffset };
}
