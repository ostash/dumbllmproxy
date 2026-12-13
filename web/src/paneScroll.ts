// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

// Helpers for moving around inside the conversation pane, which is its own
// scroll container with a sticky head.

const MARGIN = 6;

export function headHeight(pane: HTMLElement): number {
  return pane.querySelector<HTMLElement>(".pane-head")?.offsetHeight ?? 0;
}

export function findNode(pane: HTMLElement, id: string): HTMLElement | null {
  return pane.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(id)}"]`);
}

// topWithin returns the element's top edge relative to the visible area of
// the pane (just below the sticky head).
export function topWithin(pane: HTMLElement, el: Element): number {
  return el.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientTop - headHeight(pane);
}

const running = new WeakMap<HTMLElement, () => void>();

// scrollPaneTo scrolls to the position computed by target and keeps
// correcting it for a while. The tree uses content-visibility: auto, so
// messages skipped by the browser have estimated heights; as they are
// rendered on the way, the real layout moves the target and one jump lands
// off. Each frame re-measures and re-scrolls until the position is stable.
export function scrollPaneTo(pane: HTMLElement, target: () => number | null) {
  running.get(pane)?.();
  let cancelled = false;
  let stable = 0;
  let frames = 0;
  const cancel = () => {
    cancelled = true;
    pane.removeEventListener("wheel", cancel);
    pane.removeEventListener("pointerdown", cancel);
    running.delete(pane);
  };
  running.set(pane, cancel);
  pane.addEventListener("wheel", cancel, { passive: true });
  pane.addEventListener("pointerdown", cancel);
  const step = () => {
    if (cancelled) return;
    const top = target();
    if (top !== null) {
      const max = pane.scrollHeight - pane.clientHeight;
      const wanted = Math.max(0, Math.min(max, top));
      if (Math.abs(wanted - pane.scrollTop) > 1) {
        pane.scrollTop = wanted;
        stable = 0;
      } else {
        stable += 1;
      }
    }
    frames += 1;
    if (stable >= 3 || frames > 90) {
      cancel();
      return;
    }
    requestAnimationFrame(step);
  };
  step();
}

export function scrollToNode(pane: HTMLElement, id: string) {
  scrollPaneTo(pane, () => {
    const el = findNode(pane, id);
    return el ? pane.scrollTop + topWithin(pane, el) - MARGIN : null;
  });
}

export function scrollToEnd(pane: HTMLElement) {
  scrollPaneTo(pane, () => pane.scrollHeight - pane.clientHeight);
}

export function atEnd(pane: HTMLElement): boolean {
  return pane.scrollHeight - pane.clientHeight - pane.scrollTop < 4;
}
