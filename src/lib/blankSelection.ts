/**
 * Notepad-style selection that starts on blank space: the empty page below the text and the side margins.
 * Editor and Source decide what a pointer position means; this file only follows the pointer.
 */

/** Largest scroll step (px) per frame while the pointer is held past the top or bottom of the pane. */
const MAX_STEP = 40;

/** Keeps x inside the text column, so a press in the margin lands on the nearest line. */
export function clampToColumn(x: number, column: DOMRect): number {
  return Math.min(Math.max(x, column.left + 2), column.right - 2);
}

/** True when a press landed on the pane's vertical scrollbar, which keeps its own drag. */
export function onScrollbar(e: MouseEvent, pane: HTMLElement): boolean {
  const box = pane.getBoundingClientRect();
  const scale = pane.offsetWidth ? box.width / pane.offsetWidth : 1;
  return e.clientX >= box.left + (pane.clientLeft + pane.clientWidth) * scale;
}

/**
 * Follows the pointer after a press until the button is released. `move` gets the pointer x and a y held inside the
 * visible pane. While the pointer is past the pane's top or bottom edge the pane scrolls and `move` runs every frame,
 * so the selection keeps growing into text that was off screen. Returns a function that stops following early.
 */
export function followPointer(pane: HTMLElement, move: (x: number, y: number) => void): () => void {
  let x = 0;
  let y = 0;
  let frame = 0;

  /** Pixels the pointer is past the pane's visible edge: negative above, positive below, 0 inside. */
  const past = (): number => {
    const box = pane.getBoundingClientRect();
    if (y < box.top) return y - box.top;
    if (y > box.bottom) return y - box.bottom;
    return 0;
  };
  const visibleY = (): number => {
    const box = pane.getBoundingClientRect();
    return Math.min(Math.max(y, box.top + 1), box.bottom - 1);
  };

  const tick = () => {
    frame = 0;
    const distance = past();
    if (!distance) return;
    const before = pane.scrollTop;
    pane.scrollTop += Math.sign(distance) * Math.min(MAX_STEP, 4 + Math.abs(distance) * 0.25);
    // Stop at the end of the scroll range; the next pointer move starts it again.
    if (pane.scrollTop === before) return;
    move(x, visibleY());
    frame = requestAnimationFrame(tick);
  };

  const stop = () => {
    cancelAnimationFrame(frame);
    frame = 0;
    window.removeEventListener('mousemove', onMove);
    window.removeEventListener('mouseup', stop);
    window.removeEventListener('blur', stop);
  };

  const onMove = (e: MouseEvent) => {
    // A button released outside the window never sends mouseup here: the held button is the only signal left.
    if (e.buttons === 0) {
      stop();
      return;
    }
    x = e.clientX;
    y = e.clientY;
    move(x, visibleY());
    if (!frame && past()) frame = requestAnimationFrame(tick);
  };

  window.addEventListener('mousemove', onMove);
  window.addEventListener('mouseup', stop);
  window.addEventListener('blur', stop);
  return stop;
}
