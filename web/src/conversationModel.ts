// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

import type { ConversationNode } from "./types";
import { prettyJSON } from "./format";

export type DisplayNode = Omit<ConversationNode, "children"> & {
  children: DisplayNode[];
  toolResultsByCallId?: Record<string, ConversationNode[]>;
  // Set on the synthetic "gap" node that stands in for hidden messages.
  gapCount?: number;
};

export type ToolCallView = { id?: string; type?: string; name?: string; arguments?: unknown };

export function parseToolArguments(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export function formatToolArguments(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const parsed = parseToolArguments(value);
  if (typeof parsed === "string") return parsed;
  return prettyJSON(parsed);
}

export function parseToolCalls(value: unknown): ToolCallView[] {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [];
  return list.map((item) => {
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const fn = (obj.function ?? {}) as Record<string, unknown>;
      return {
        id: typeof obj.id === "string" ? obj.id : undefined,
        type: typeof obj.type === "string" ? obj.type : undefined,
        name: typeof fn.name === "string" ? fn.name : undefined,
        arguments: fn.arguments
      };
    }
    return { arguments: item };
  });
}

export function buildDisplayTree(roots: ConversationNode[]): DisplayNode[] {
  return roots.map((node) => {
    const display: DisplayNode = {
      ...node,
      children: buildDisplayTree(node.children ?? [])
    };
    if (display.role !== "assistant") {
      return display;
    }
    const callIds = new Set(
      parseToolCalls(display.tool_calls)
        .map((call) => call.id)
        .filter((id): id is string => Boolean(id))
    );
    if (callIds.size === 0 || display.children.length === 0) {
      return display;
    }

    const results: Record<string, ConversationNode[]> = {};
    let rest = display.children;
    while (rest.length > 0) {
      const first = rest[0];
      if (first.role !== "tool" || !first.tool_call_id || !callIds.has(first.tool_call_id)) {
        break;
      }
      (results[first.tool_call_id] ??= []).push(first);
      rest = first.children ?? [];
    }
    if (Object.keys(results).length > 0) {
      display.toolResultsByCallId = results;
      display.children = rest;
    }
    return display;
  });
}

// Density decides how much of the machinery between chat messages is shown.
export type Density = "all" | "notools" | "chat";

export const GAP_ROLE = "gap";

function hasText(value?: string): boolean {
  return Boolean(value && value.trim());
}

// classifyForDensity returns the node to render, or null when the node is
// hidden, together with the number of steps the node accounts for.
function classifyForDensity(node: DisplayNode, density: Density): { shown: DisplayNode | null; steps: number } {
  const calls = parseToolCalls(node.tool_calls).length;
  const steps = Math.max(1, calls);
  if (density === "chat") {
    const chatRole = node.role === "user" || node.role === "assistant";
    if (!chatRole || !hasText(node.content)) return { shown: null, steps };
    return {
      shown: { ...node, reasoning: undefined, tool_calls: undefined, toolResultsByCallId: undefined },
      steps: 0
    };
  }
  if (node.role === "tool") return { shown: null, steps: 1 };
  if (calls > 0) {
    if (!hasText(node.content) && !node.reasoning) return { shown: null, steps: calls };
    return { shown: { ...node, tool_calls: undefined, toolResultsByCallId: undefined }, steps: 0 };
  }
  return { shown: node, steps: 0 };
}

// applyDensity drops the nodes a density mode hides and replaces each run of
// consecutive hidden nodes with one gap node that keeps the run's children.
export function applyDensity(nodes: DisplayNode[], density: Density): DisplayNode[] {
  if (density === "all") return nodes;
  return nodes.map((node) => {
    const children = applyDensity(node.children ?? [], density);
    const { shown, steps } = classifyForDensity(node, density);
    if (shown) return { ...shown, children };
    const next = children[0];
    if (children.length === 1 && next.role === GAP_ROLE) {
      return { ...next, id: `gap:${node.id}`, gapCount: (next.gapCount ?? 0) + steps };
    }
    return {
      id: `gap:${node.id}`,
      role: GAP_ROLE,
      source_request_id: node.source_request_id,
      request_ids: [],
      children,
      gapCount: steps
    };
  });
}

export type OutlineEntry = {
  id: string;
  kind: "system" | "turn" | "latest";
  label: string;
  // 1-based position among the user turns.
  turn?: number;
};

const OUTLINE_LABEL_CHARS = 80;

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  const flat = line.replace(/\s+/g, " ").trim();
  return flat.length > OUTLINE_LABEL_CHARS ? `${flat.slice(0, OUTLINE_LABEL_CHARS - 1)}…` : flat;
}

// buildOutline lists the places worth jumping to: the system prompt, every
// user message with text, and the last assistant message with text.
export function buildOutline(roots: ConversationNode[]): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  let latest: OutlineEntry | undefined;
  let turn = 0;
  let sawSystem = false;
  const visit = (nodes: ConversationNode[]) => {
    for (const node of nodes) {
      if (node.role === "system" && !sawSystem) {
        sawSystem = true;
        entries.push({ id: node.id, kind: "system", label: "System" });
      } else if (node.role === "user" && hasText(node.content)) {
        turn += 1;
        entries.push({ id: node.id, kind: "turn", turn, label: firstLine(node.content ?? "") });
      } else if (node.role === "assistant" && hasText(node.content)) {
        latest = { id: node.id, kind: "latest", label: "Latest reply" };
      }
      visit(node.children ?? []);
    }
  };
  visit(roots);
  if (latest) entries.push(latest);
  return entries;
}

// Text of tool arguments as the inspector renders it: one block per field when
// a field holds multi-line text, otherwise pretty-printed JSON. The search
// index and the tool call view must agree so that the n-th hit in the data is
// the n-th hit on screen.
export function toolArgumentsText(value: unknown): string {
  if (value === undefined || value === null || value === "") return "";
  const parsed = parseToolArguments(value);
  if (typeof parsed === "string") return parsed;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const entries = Object.entries(parsed as Record<string, unknown>);
    if (entries.some(([, field]) => typeof field === "string" && field.includes("\n"))) {
      return entries
        .map(([key, field]) => key + (typeof field === "string" ? field : (JSON.stringify(field) ?? String(field))))
        .join("");
    }
  }
  return formatToolArguments(value) ?? "";
}
