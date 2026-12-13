// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

import { createContext, useCallback, useContext, useEffect, useRef, useSyncExternalStore } from "react";

// RevealStore lets the in-pane search open collapsed material (message
// bodies, "show full" text, reasoning and tool call disclosures) without
// re-rendering the tree: each component subscribes to its own key only. A
// reveal is a token that changes every time, so revealing the same thing
// twice still fires after the reader closed it.
export class RevealStore {
  private tokens = new Map<string, number>();
  private listeners = new Map<string, Set<() => void>>();
  private counter = 0;

  reveal(keys: string[]) {
    const token = ++this.counter;
    for (const key of keys) {
      this.tokens.set(key, token);
      this.listeners.get(key)?.forEach((fn) => fn());
    }
  }

  token(key: string): number {
    return this.tokens.get(key) ?? 0;
  }

  subscribe(key: string, fn: () => void): () => void {
    let set = this.listeners.get(key);
    if (!set) {
      set = new Set();
      this.listeners.set(key, set);
    }
    set.add(fn);
    return () => {
      set.delete(fn);
    };
  }
}

export const RevealContext = createContext<RevealStore | null>(null);

const noop = () => {};

// useReveal runs onReveal when the key is revealed, and on mount if it was
// revealed before the component existed (closed content is not mounted).
export function useReveal(key: string | undefined, onReveal: () => void) {
  const store = useContext(RevealContext);
  const subscribe = useCallback(
    (fn: () => void) => (store && key ? store.subscribe(key, fn) : noop),
    [store, key]
  );
  const token = useSyncExternalStore(subscribe, () => (store && key ? store.token(key) : 0));
  const latest = useRef(onReveal);
  latest.current = onReveal;
  useEffect(() => {
    if (token) latest.current();
  }, [token]);
}

export const revealKeys = {
  body: (nodeId: string) => `body|${nodeId}`,
  content: (nodeId: string) => `content|${nodeId}`,
  reasoning: (nodeId: string) => `reasoning|${nodeId}`,
  call: (nodeId: string, index: number) => `call|${nodeId}|${index}`
};

export const fieldKeys = {
  content: (nodeId: string) => `${nodeId}|content`,
  reasoning: (nodeId: string) => `${nodeId}|reasoning`,
  callName: (nodeId: string, index: number) => `${nodeId}|call|${index}|name`,
  callArgs: (nodeId: string, index: number) => `${nodeId}|call|${index}|args`,
  callResult: (nodeId: string, index: number, k: number) => `${nodeId}|call|${index}|result|${k}`
};
