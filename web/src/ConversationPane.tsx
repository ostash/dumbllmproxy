// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ConversationNode } from "./types";
import { ConversationTree } from "./ConversationTree";
import { buildOutline, type Density, type OutlineEntry } from "./conversationModel";
import { atEnd, findNode, scrollToEnd, scrollToNode, topWithin } from "./paneScroll";

type Props = {
  roots: ConversationNode[];
  // The Conversation/Payload switch, owned by the inspector.
  modeSwitch: ReactNode;
};

const DENSITY_KEY = "dumbllmproxy.requestDensity";

const DENSITIES: { value: Density; label: string; title: string }[] = [
  { value: "all", label: "All", title: "Show every message, reasoning block and tool call" },
  { value: "notools", label: "No tools", title: "Hide tool calls and tool results" },
  { value: "chat", label: "Chat", title: "Show only user and assistant text" }
];

function readDensity(): Density {
  try {
    const stored = window.localStorage.getItem(DENSITY_KEY);
    if (stored === "notools" || stored === "chat") return stored;
  } catch {
    // Storage may be unavailable; fall back to showing everything.
  }
  return "all";
}

function writeDensity(density: Density) {
  try {
    window.localStorage.setItem(DENSITY_KEY, density);
  } catch {
    // The choice still applies to this page.
  }
}

const NO_REQUEST_IDS: number[] = [];

const Tree = memo(ConversationTree);

// Distance below the sticky head that counts as "the line being read".
const READING_LINE = 24;

function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

// useActiveEntry tracks which outline entry the reader is at: the last one
// whose message has reached the reading line.
function useActiveEntry(paneRef: RefObject<HTMLElement | null>, entries: OutlineEntry[]) {
  const [active, setActive] = useState<string | undefined>();
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane || entries.length === 0) {
      setActive(undefined);
      return;
    }
    let frame = 0;
    const update = () => {
      frame = 0;
      if (atEnd(pane) && pane.scrollTop > 0) {
        setActive(entries[entries.length - 1].id);
        return;
      }
      let lo = 0;
      let hi = entries.length - 1;
      let found = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const el = findNode(pane, entries[mid].id);
        if (el && topWithin(pane, el) <= READING_LINE) {
          found = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      setActive(entries[found].id);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    schedule();
    pane.addEventListener("scroll", schedule, { passive: true });
    return () => {
      pane.removeEventListener("scroll", schedule);
      if (frame) cancelAnimationFrame(frame);
    };
  }, [paneRef, entries]);
  return [active, setActive] as const;
}

function entryText(entry: OutlineEntry): string {
  return entry.kind === "turn" ? `${entry.turn}. ${entry.label}` : entry.label;
}

// ConversationPane is the conversation half of the request inspector's pane:
// the sticky head with its reading controls, and the message tree.
export function ConversationPane({ roots, modeSwitch }: Props) {
  const [density, setDensityState] = useState<Density>(readDensity);
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>();

  const setDensity = useCallback((next: Density) => {
    setDensityState(next);
    writeDensity(next);
  }, []);
  const onSelect = useCallback((node: ConversationNode) => setSelectedNodeId(node.id), []);

  const paneRef = useRef<HTMLElement>(null);
  const outlineRef = useRef<HTMLDivElement>(null);
  const allEntries = useMemo(() => buildOutline(roots), [roots]);
  // User turns are always shown; the system message is hidden by Chat.
  const entries = useMemo(
    () => (density === "chat" ? allEntries.filter((e) => e.kind !== "system") : allEntries),
    [allEntries, density]
  );
  const [active, setActive] = useActiveEntry(paneRef, entries);

  const goTo = useCallback((id: string) => {
    if (!paneRef.current) return;
    setActive(id);
    scrollToNode(paneRef.current, id);
  }, [setActive]);

  // Keep the sticky outline column below the (possibly wrapped) pane head.
  useEffect(() => {
    const pane = paneRef.current;
    const head = pane?.querySelector<HTMLElement>(".pane-head");
    if (!pane || !head) return;
    const sync = () => pane.style.setProperty("--pane-head-h", `${head.offsetHeight}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(head);
    return () => observer.disconnect();
  }, []);

  // Keep the active entry visible inside the outline column.
  useEffect(() => {
    const column = outlineRef.current;
    const el = active ? column?.querySelector<HTMLElement>(`[data-entry="${CSS.escape(active)}"]`) : null;
    if (!column || !el) return;
    if (el.offsetTop < column.scrollTop) column.scrollTop = el.offsetTop - 8;
    else if (el.offsetTop + el.offsetHeight > column.scrollTop + column.clientHeight) {
      column.scrollTop = el.offsetTop + el.offsetHeight - column.clientHeight + 8;
    }
  }, [active]);

  // n / p step through user turns, e jumps to the end.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || isTextField(e.target)) return;
      const pane = paneRef.current;
      if (!pane) return;
      if (e.key === "e") {
        e.preventDefault();
        scrollToEnd(pane);
        return;
      }
      if (e.key !== "n" && e.key !== "p") return;
      const turns = entries.filter((t) => t.kind === "turn");
      const tops = turns.map((t) => {
        const el = findNode(pane, t.id);
        return el ? topWithin(pane, el) : null;
      });
      let target: OutlineEntry | undefined;
      if (e.key === "n") {
        target = turns.find((_, i) => tops[i] !== null && tops[i]! > READING_LINE);
      } else {
        for (let i = turns.length - 1; i >= 0; i--) {
          if (tops[i] !== null && tops[i]! < -2) {
            target = turns[i];
            break;
          }
        }
      }
      e.preventDefault();
      if (target) goTo(target.id);
      else if (e.key === "n") scrollToEnd(pane);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [entries, goTo]);

  return (
    <section className="pane reading-pane" ref={paneRef}>
      <div className="pane-head reading-head">
        <h2>Conversation</h2>
        <div className="pane-tools">
          {entries.length > 0 && (
            <select
              className="outline-select"
              aria-label="Jump to turn"
              value={active ?? ""}
              onChange={(e) => goTo(e.target.value)}
            >
              {entries.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entryText(entry)}
                </option>
              ))}
            </select>
          )}
          <button
            className="secondary pane-tool-button"
            title="Jump to the end of the conversation (e)"
            onClick={() => paneRef.current && scrollToEnd(paneRef.current)}
          >
            Jump to end
          </button>
          <div className="segmented" role="group" aria-label="Message density">
            {DENSITIES.map((d) => (
              <button
                key={d.value}
                className={density === d.value ? "active" : ""}
                title={d.title}
                onClick={() => setDensity(d.value)}
              >
                {d.label}
              </button>
            ))}
          </div>
          {modeSwitch}
        </div>
      </div>
      <div className="pane-body">
        {entries.length > 0 && (
          <nav className="outline" aria-label="Turn outline" ref={outlineRef}>
            {entries.map((entry) => (
              <button
                key={entry.id}
                data-entry={entry.id}
                className={`outline-entry outline-${entry.kind}${entry.id === active ? " active" : ""}`}
                title={entryText(entry)}
                onClick={() => goTo(entry.id)}
              >
                {entry.kind === "turn" && <span className="outline-num">{entry.turn}</span>}
                <span className="outline-label">{entry.label}</span>
              </button>
            ))}
          </nav>
        )}
        <Tree
          roots={roots}
          selectedNodeId={selectedNodeId}
          selectedRequestIds={NO_REQUEST_IDS}
          showSourceRequest={false}
          density={density}
          onSelect={onSelect}
        />
      </div>
    </section>
  );
}
