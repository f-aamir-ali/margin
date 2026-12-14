// @vitest-environment jsdom
import { sourceApi } from './sourceApi';
import { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, it } from 'vitest';
import { spellCheck } from './platform';
import { matchCase, wordAt, wordSpan } from './spelling';

afterEach(() => {
  document.body.innerHTML = '';
});

describe('wordSpan', () => {
  it('finds the word an offset touches, on either side of it', () => {
    expect(wordSpan('a teh cat', 3)).toEqual([2, 5]);
    expect(wordSpan('a teh cat', 2)).toEqual([2, 5]);
    expect(wordSpan('a teh cat', 5)).toEqual([2, 5]);
  });

  it('keeps an apostrophe inside a word and drops one at the edge', () => {
    expect(wordSpan("it's fine", 2)).toEqual([0, 4]);
    expect(wordSpan("'quoted'", 3)).toEqual([1, 7]);
  });

  it('is null between words and on numbers', () => {
    expect(wordSpan('a  b', 2)).toBeNull();
    expect(wordSpan('room 404', 6)).toBeNull();
  });
});

describe('matchCase', () => {
  it('keeps the case of the word it replaces', () => {
    expect(matchCase('teh', 'the')).toBe('the');
    expect(matchCase('Teh', 'the')).toBe('The');
    expect(matchCase('TEH', 'the')).toBe('THE');
  });
});

describe('spellCheck', () => {
  it('gives no answer outside the desktop app', async () => {
    expect(await spellCheck('teh')).toBeNull();
  });
});

describe('wordAt', () => {
  it('finds the word at the caret of a text field', () => {
    const input = document.createElement('input');
    input.value = 'a teh cat';
    document.body.append(input);
    input.setSelectionRange(3, 3);
    expect(wordAt(input, 0, 0)?.word).toBe('teh');
  });

  it('finds the word at the caret of a rich text editor', () => {
    const root = document.createElement('div');
    root.setAttribute('contenteditable', 'true');
    root.innerHTML = '<p>a teh cat</p>';
    document.body.append(root);
    const text = root.querySelector('p')!.firstChild!;
    const range = document.createRange();
    range.setStart(text, 4);
    range.collapse(true);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    expect(wordAt(root, 0, 0)?.word).toBe('teh');
  });

  it('replaces the word in the Markdown source editor through the editor', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const view = new EditorView({ doc: 'a teh cat', parent: host });
    sourceApi.view = view;
    view.dispatch({ selection: { anchor: 3 } });
    const content = host.querySelector<HTMLElement>('.cm-content')!;

    const found = wordAt(content, 0, 0);
    expect(found?.word).toBe('teh');
    found?.replace('the');
    expect(view.state.doc.toString()).toBe('a the cat');

    // The text under the word changed since the click: nothing is replaced.
    view.dispatch({ changes: { from: 0, to: 1, insert: 'x' } });
    found?.replace('then');
    expect(view.state.doc.toString()).toBe('x the cat');
    sourceApi.view = null;
    view.destroy();
  });
});
