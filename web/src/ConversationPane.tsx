// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { ConversationNode } from "./types";
import { ConversationTree } from "./ConversationTree";
import { buildDisplayTree, buildOutline, type Density, type OutlineEntry } from "./conversationModel";
import {
    buildSearchFields,
  fieldRanges,
  findMatches,
  hiddenByDensity,
  type SearchMatch
} from "./conversationSearch";
import { RevealStore } from "./reveal";
import { atEnd, findNode, headHeight, scrollPaneTo, scrollToEnd, scrollToNode, topWithin } from "./paneScroll";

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

const HIGHLIGHT_ALL = "find-match";
const HIGHLIGHT_CURRENT = "find-current";
const FALLBACK_CLASS = "find-hit";

function highlightsSupported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

function clearHighlights(pane: HTMLElement | null) {
  if (highlightsSupported()) {
    CSS.highlights.delete(HIGHLIGHT_ALL);
    CSS.highlights.delete(HIGHLIGHT_CURRENT);
  }
  pane?.querySelectorAll(`.${FALLBACK_CLASS}`).forEach((el) => el.classList.remove(FALLBACK_CLASS));
}

function fieldElements(pane: HTMLElement): Map<string, HTMLElement> {
  const map = new Map<string, HTMLElement>();
  pane.querySelectorAll<HTMLElement>("[data-field]").forEach((el) => map.set(el.dataset.field ?? "", el));
  return map;
}

// currentRange finds the DOM range of a match. The data and the rendered text
// can disagree slightly (markdown drops markup), so an index past the last
// rendered hit falls back to the last one.
function currentRange(pane: HTMLElement, match: SearchMatch, lowerQuery: string): { el: HTMLElement | null; range: Range | null } {
  const el = fieldElements(pane).get(match.field.key) ?? null;
  if (!el) return { el, range: null };
  const ranges = fieldRanges(el, lowerQuery);
  return { el, range: ranges[Math.min(match.nth, ranges.length - 1)] ?? null };
}

// paintHighlights marks every hit in the rendered text with the CSS Custom
// Highlight API, so the React tree stays untouched, and the current hit with
// a second highlight. Without the API it outlines the current block.
function paintHighlights(pane: HTMLElement, lowerQuery: string, current: SearchMatch | undefined) {
  clearHighlights(pane);
  if (!lowerQuery) return;
  const all: Range[] = [];
  let cur: Range | undefined;
  let curEl: HTMLElement | undefined;
  fieldElements(pane).forEach((el, key) => {
    if (!el.textContent?.toLowerCase().includes(lowerQuery)) return;
    const ranges = fieldRanges(el, lowerQuery);
    all.push(...ranges);
    if (current && key === current.field.key && ranges.length) {
      cur = ranges[Math.min(current.nth, ranges.length - 1)];
      curEl = el;
    }
  });
  if (highlightsSupported()) {
    CSS.highlights.set(HIGHLIGHT_ALL, new Highlight(...all));
    if (cur) CSS.highlights.set(HIGHLIGHT_CURRENT, new Highlight(cur));
  } else {
    curEl?.classList.add(FALLBACK_CLASS);
  }
}

function entryText(entry: OutlineEntry): string {
  return entry.kind === "turn" ? `${entry.turn}. ${entry.label}` : entry.label;
}

// ConversationPane is the conversation half of the request inspector's pane:
// the sticky head with its reading controls, and the message tree.
export function ConversationPane({ roots, modeSwitch }: Props) {
  const [density, setDensityState] = useState<Density>(readDensity);
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>();
  const densityRef = useRef(density);
  densityRef.current = density;
  // Density to restore when the search is cleared, if a hit forced "All".
  const savedDensity = useRef<Density | null>(null);

  const setDensity = useCallback((next: Density) => {
    savedDensity.current = null;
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

  // Find in conversation. Hits are counted from the data, so closed
  // disclosures and truncated text are searched too.
  const [searchInput, setSearchInput] = useState("");
  // The query follows the input after a pause, but clearing it is immediate.
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!searchInput.trim()) {
      setQuery("");
      return;
    }
    const timer = window.setTimeout(() => setQuery(searchInput), 200);
    return () => window.clearTimeout(timer);
  }, [searchInput]);
  const lowerQuery = query.toLowerCase();
  const inputRef = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState(0);
  const revealStore = useMemo(() => new RevealStore(), []);
  const fields = useMemo(() => buildSearchFields(buildDisplayTree(roots)), [roots]);
  const { matches, capped } = useMemo(() => findMatches(fields, query), [fields, query]);
  const matchesRef = useRef(matches);
  matchesRef.current = matches;
  const cursorRef = useRef(0);
  const queryRef = useRef(lowerQuery);
  queryRef.current = lowerQuery;
  const focusFrame = useRef(0);

  const repaint = useCallback(() => {
    const pane = paneRef.current;
    if (pane) paintHighlights(pane, queryRef.current, matchesRef.current[cursorRef.current]);
  }, []);

  // Show a hit: reveal what hides it, mark it, and scroll it into view.
  const navigate = useCallback(
    (index: number) => {
      const list = matchesRef.current;
      if (list.length === 0) return;
      const i = ((index % list.length) + list.length) % list.length;
      const match = list[i];
      cursorRef.current = i;
      setCursor(i);
      if (hiddenByDensity(match.field, densityRef.current)) {
        if (savedDensity.current === null) savedDensity.current = densityRef.current;
        densityRef.current = "all";
        setDensityState("all");
      }
      revealStore.reveal(match.field.reveal);
      cancelAnimationFrame(focusFrame.current);
      let tries = 0;
      const attempt = () => {
        const pane = paneRef.current;
        if (!pane || cursorRef.current !== i) return;
        const { el } = currentRange(pane, match, queryRef.current);
        // The disclosure may still be opening; wait for its field to render.
        if (!el && tries++ < 40) {
          focusFrame.current = requestAnimationFrame(attempt);
          return;
        }
        if (!el) {
          scrollToNode(pane, match.field.nodeId);
          return;
        }
        paintHighlights(pane, queryRef.current, match);
        scrollPaneTo(pane, () => {
          const { el: target, range } = currentRange(pane, match, queryRef.current);
          const rect = (range ?? target)?.getBoundingClientRect();
          if (!rect) return null;
          const paneTop = pane.getBoundingClientRect().top + pane.clientTop + headHeight(pane);
          const visible = pane.clientHeight - headHeight(pane);
          const offset = rect.top - paneTop;
          // Leave the view alone when the hit is already comfortably in it.
          if (offset > 30 && offset < visible - 60) return pane.scrollTop;
          return pane.scrollTop + offset - visible / 3;
        });
      };
      focusFrame.current = requestAnimationFrame(() => requestAnimationFrame(attempt));
    },
    [revealStore]
  );
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  // A new query shows its first hit; clearing it removes the marks and puts
  // the density back.
  useEffect(() => {
    cursorRef.current = 0;
    setCursor(0);
    if (matches.length > 0) {
      navigateRef.current(0);
      return;
    }
    cancelAnimationFrame(focusFrame.current);
    repaint();
    if (!lowerQuery && savedDensity.current !== null) {
      if (densityRef.current === "all") setDensityState(savedDensity.current);
      savedDensity.current = null;
    }
  }, [matches, lowerQuery, repaint]);

  // Text changes as hits are revealed and messages are expanded; keep the
  // marks in step with what is on screen.
  useEffect(() => {
    const pane = paneRef.current;
    const body = pane?.querySelector(".pane-body");
    if (!pane || !body || !lowerQuery) return;
    let timer = 0;
    const observer = new MutationObserver(() => {
      window.clearTimeout(timer);
      timer = window.setTimeout(repaint, 120);
    });
    observer.observe(body, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      window.clearTimeout(timer);
    };
  }, [lowerQuery, repaint]);

  useEffect(() => () => clearHighlights(null), []);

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
      if (e.key === "/") {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        return;
      }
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
          <div className="find-box">
            <input
              ref={inputRef}
              type="search"
              className="find-input"
              placeholder="Find in conversation (/)"
              aria-label="Find in conversation"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  navigate(cursorRef.current + (e.shiftKey ? -1 : 1));
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setSearchInput("");
                  e.currentTarget.blur();
                }
              }}
            />
            {query && (
              <span className="find-count">
                {matches.length ? `${cursor + 1} / ${matches.length}${capped ? "+" : ""}` : "0 / 0"}
              </span>
            )}
            <button
              className="secondary pane-tool-button"
              title="Previous match (Shift+Enter)"
              disabled={matches.length === 0}
              onClick={() => navigate(cursorRef.current - 1)}
            >
              ↑
            </button>
            <button
              className="secondary pane-tool-button"
              title="Next match (Enter)"
              disabled={matches.length === 0}
              onClick={() => navigate(cursorRef.current + 1)}
            >
              ↓
            </button>
          </div>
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
          revealStore={revealStore}
          onSelect={onSelect}
        />
      </div>
    </section>
  );
}
