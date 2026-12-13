// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

import { memo, useCallback, useState, type ReactNode } from "react";
import type { ConversationNode } from "./types";
import { ConversationTree } from "./ConversationTree";
import type { Density } from "./conversationModel";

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

  return (
    <section className="pane">
      <div className="pane-head reading-head">
        <h2>Conversation</h2>
        <div className="pane-tools">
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
      <Tree
        roots={roots}
        selectedNodeId={selectedNodeId}
        selectedRequestIds={NO_REQUEST_IDS}
        showSourceRequest={false}
        density={density}
        onSelect={onSelect}
      />
    </section>
  );
}
