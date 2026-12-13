// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

import { parseToolCalls, toolArgumentsText, type Density, type DisplayNode } from "./conversationModel";
import { fieldKeys, revealKeys } from "./reveal";

export type FieldKind = "content" | "reasoning" | "callName" | "callArgs" | "callResult";

// SearchField is one piece of text the inspector can render, in the order it
// appears on screen.
export type SearchField = {
  key: string;
  nodeId: string;
  role: string;
  kind: FieldKind;
  lower: string;
  // Keys to reveal so the field is visible.
  reveal: string[];
};

export type SearchMatch = { field: SearchField; nth: number };

export const MATCH_CAP = 5000;

// buildSearchFields indexes message content, reasoning, tool call names and
// arguments, and tool results. Lower-casing happens once here.
export function buildSearchFields(roots: DisplayNode[]): SearchField[] {
  const out: SearchField[] = [];
  const add = (node: DisplayNode, key: string, kind: FieldKind, text: string | undefined, reveal: string[]) => {
    if (!text) return;
    out.push({ key, nodeId: node.id, role: node.role, kind, lower: text.toLowerCase(), reveal });
  };
  const visit = (nodes: DisplayNode[]) => {
    for (const node of nodes) {
      const body = revealKeys.body(node.id);
      add(node, fieldKeys.content(node.id), "content", node.content, [body, revealKeys.content(node.id)]);
      add(node, fieldKeys.reasoning(node.id), "reasoning", node.reasoning, [body, revealKeys.reasoning(node.id)]);
      parseToolCalls(node.tool_calls).forEach((call, i) => {
        const reveal = [body, revealKeys.call(node.id, i)];
        add(node, fieldKeys.callName(node.id, i), "callName", call.name, reveal);
        add(node, fieldKeys.callArgs(node.id, i), "callArgs", toolArgumentsText(call.arguments), reveal);
        const results = call.id ? (node.toolResultsByCallId?.[call.id] ?? []) : [];
        results.forEach((result, k) => {
          add(node, fieldKeys.callResult(node.id, i, k), "callResult", result.content, reveal);
        });
      });
      visit(node.children ?? []);
    }
  };
  visit(roots);
  return out;
}

// hiddenByDensity reports whether the density mode leaves the field out.
export function hiddenByDensity(field: SearchField, density: Density): boolean {
  if (density === "all") return false;
  if (density === "chat") {
    return !(field.kind === "content" && (field.role === "user" || field.role === "assistant"));
  }
  return field.role === "tool" || field.kind === "callName" || field.kind === "callArgs" || field.kind === "callResult";
}

// findMatches counts non-overlapping case-insensitive occurrences per field,
// stopping at MATCH_CAP so a one-letter query stays cheap.
export function findMatches(fields: SearchField[], query: string): { matches: SearchMatch[]; capped: boolean } {
  const q = query.toLowerCase();
  const matches: SearchMatch[] = [];
  if (!q) return { matches, capped: false };
  for (const field of fields) {
    let pos = field.lower.indexOf(q);
    let nth = 0;
    while (pos !== -1) {
      if (matches.length >= MATCH_CAP) return { matches, capped: true };
      matches.push({ field, nth });
      nth += 1;
      pos = field.lower.indexOf(q, pos + q.length);
    }
  }
  return { matches, capped: false };
}

// fieldRanges returns the DOM ranges of every occurrence of the query in the
// element's text. Text is concatenated across child nodes so a hit may span
// inline markup such as syntax highlighting.
export function fieldRanges(el: Element, lowerQuery: string): Range[] {
  const nodes: Text[] = [];
  const starts: number[] = [];
  let text = "";
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    nodes.push(n as Text);
    starts.push(text.length);
    text += (n as Text).data;
  }
  const lower = text.toLowerCase();
  if (lower.length !== text.length) return [];
  const ranges: Range[] = [];
  // The text node holding the character at offset: the last one that
  // starts at or before it.
  const locate = (offset: number): [Text, number] => {
    let lo = 0;
    let hi = nodes.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return [nodes[lo], offset - starts[lo]];
  };
  let pos = lower.indexOf(lowerQuery);
  while (pos !== -1) {
    const range = document.createRange();
    const [startNode, startOffset] = locate(pos);
    const [endNode, endOffset] = locate(pos + lowerQuery.length - 1);
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset + 1);
    ranges.push(range);
    pos = lower.indexOf(lowerQuery, pos + lowerQuery.length);
  }
  return ranges;
}
