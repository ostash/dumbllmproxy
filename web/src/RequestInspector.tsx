// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { RequestDetail } from "./types";
import { ConversationTree } from "./ConversationTree";
import { PayloadView } from "./PayloadView";
import { JSONView } from "./JSONView";
import { ExtractedHeaders } from "./ExtractedHeaders";
import { formatCost, formatDuration, formatTimestamp, formatTokens, statusClass } from "./format";
import { TokenBreakdown } from "./TokenBreakdown";

type Props = {
  requestId: number;
  refreshKey: number;
  onBack: () => void;
  backLabel?: string;
  onOpenSession: (id: number) => void;
  prevRequestId?: number;
  nextRequestId?: number;
  onNavigateRequest: (id: number) => void;
};

type PaneMode = "conversation" | "payload";

// The details strip remembers whether it was left open, so stepping through
// requests keeps the layout the user chose.
const DETAILS_OPEN_KEY = "dumbllmproxy.requestDetailsOpen";

function readDetailsOpen(): boolean {
  try {
    return window.localStorage.getItem(DETAILS_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function writeDetailsOpen(open: boolean) {
  try {
    window.localStorage.setItem(DETAILS_OPEN_KEY, open ? "1" : "0");
  } catch {
    // Storage may be unavailable; the strip still works for this page.
  }
}

function extractedHeaderCount(value?: string): number {
  if (!value) return 0;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return Object.keys(parsed).length;
  } catch {
    // Shown raw by ExtractedHeaders.
  }
  return 0;
}

export function RequestInspector({
  requestId,
  refreshKey,
  onBack,
  backLabel = "Requests",
  onOpenSession,
  prevRequestId,
  nextRequestId,
  onNavigateRequest
}: Props) {
  const [detail, setDetail] = useState<RequestDetail | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [selectedNodeId, setSelectedNodeId] = useState<string | undefined>();
  const [paneMode, setPaneMode] = useState<PaneMode>("conversation");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [detailsOpen, setDetailsOpen] = useState(readDetailsOpen);

  const lastRequestId = useRef(requestId);

  useEffect(() => {
    if (lastRequestId.current !== requestId) {
      lastRequestId.current = requestId;
      setDetail(null);
      setSelectedNodeId(undefined);
      setPaneMode("conversation");
      setConfirmingDelete(false);
      setDeleting(false);
      setDeleteError("");
    }
  }, [requestId]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError("");
    api
      .request(requestId)
      .then((d) => {
        if (!cancelled) {
          setDetail(d);
          setPaneMode((prev) => {
            if (prev === "payload") return "payload";
            return (d.conversation?.roots?.length ?? 0) > 0 ? "conversation" : "payload";
          });
          setLoading(false);
        }
      })
      .catch((e) => {
        if (!cancelled) {
          setError(String(e));
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [requestId, refreshKey]);

  async function handleDelete() {
    setDeleting(true);
    setDeleteError("");
    try {
      await api.deleteRequest(requestId);
      onBack();
    } catch (e) {
      setDeleteError(String(e));
      setDeleting(false);
    }
  }

  if (loading && !detail) return <main className="page"><div className="empty">Loading request…</div></main>;
  if (error && !detail) return <main className="page"><div className="error-box">{error}</div></main>;
  if (!detail) return null;

  const roots = detail.conversation?.roots ?? [];
  const hasConversation = roots.length > 0;
  const hasTokens =
    detail.input_tokens !== undefined ||
    detail.output_tokens !== undefined ||
    detail.cached_input_tokens !== undefined ||
    detail.reasoning_tokens !== undefined;
  const hasUsageDetails =
    Boolean(detail.usage_json) ||
    Boolean(detail.cost_details_json) ||
    Boolean(detail.pricing_snapshot_json);
  const note = inspectorNote(paneMode, detail);
  const headerCount = extractedHeaderCount(detail.metadata_json);
  const detailsHint = [
    detail.parser || "no parser",
    [detail.request_content_type, detail.response_content_type].filter(Boolean).join(" → "),
    formatDuration(detail.started_at, detail.completed_at),
    `${headerCount} extracted header${headerCount === 1 ? "" : "s"}`
  ].filter(Boolean).join(" · ");

  return (
    <main className="page inspector-page">
      {error && <div className="error-box">{error}</div>}
      <div className="inspector-head">
        <button className="back-button" onClick={onBack}>← {backLabel}</button>
        <div className="inspector-nav">
          <button
            className="secondary"
            disabled={prevRequestId === undefined}
            onClick={() => prevRequestId !== undefined && onNavigateRequest(prevRequestId)}
            title="Previous request (lower ID)"
          >
            ← Prev
          </button>
          <button
            className="secondary"
            disabled={nextRequestId === undefined}
            onClick={() => nextRequestId !== undefined && onNavigateRequest(nextRequestId)}
            title="Next request (higher ID)"
          >
            Next →
          </button>
        </div>
        <div className="inspector-title">
          <h1>
            Request #{detail.id}
          </h1>
          <p className="muted">
            <span className={statusClass(detail.status_code)}>{detail.status_code || "ERR"}</span>{" "}
            {detail.method} {[detail.provider, detail.endpoint].filter(Boolean).join(" ")} · {formatTimestamp(detail.started_at)}
            {detail.model && <> · {detail.model}</>}
            {detail.harness && <span className="chip">{detail.harness}</span>}
            {detail.streamed && <span className="chip">streamed</span>}
            {detail.incomplete && <span className="chip warn">incomplete</span>}
            {detail.has_tool_calls && <span className="chip">tools</span>}
          </p>
        </div>
        <div className="summary-stats">
          <div className="stat token-stat">
            <div className="stat-label">Tokens</div>
            <div className="stat-value">{formatTokens(detail.total_tokens)}</div>
            {hasTokens && (
              <TokenBreakdown
                input={detail.input_tokens}
                cached={detail.cached_input_tokens}
                generated={detail.output_tokens}
                reasoning={detail.reasoning_tokens}
                compact
              />
            )}
          </div>
          <Stat label="Cost" value={formatCost(detail.cost_amount)} />
          <div className="stat">
            <div className="stat-label">Session</div>
            <div className="stat-value">
              {detail.session_key || "unassigned"}
              {detail.session_id !== undefined && (
                <>
                  {" "}
                  <button
                    className="link-button"
                    title="Open session"
                    onClick={() => onOpenSession(detail.session_id!)}
                  >
                    open
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
        <button
          className="danger"
          onClick={() => setConfirmingDelete(true)}
          disabled={confirmingDelete || deleting}
        >
          Delete
        </button>
      </div>

      {confirmingDelete && (
        <div className="danger-box">
          <span>Delete request #{detail.id}? This cannot be undone.</span>
          <div className="danger-actions">
            <button className="danger" onClick={handleDelete} disabled={deleting}>
              {deleting ? "Deleting…" : "Delete"}
            </button>
            <button className="secondary" onClick={() => setConfirmingDelete(false)} disabled={deleting}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {deleteError && <div className="error-box">{deleteError}</div>}

      {detail.parse_error && (
        <div className="warn-box">
          <strong>Capture warning:</strong> {detail.parse_error}
        </div>
      )}

      {note && <div className="inspector-note">{note}</div>}

      <details
        className="details-strip"
        open={detailsOpen}
        onToggle={(e) => {
          const open = e.currentTarget.open;
          setDetailsOpen(open);
          writeDetailsOpen(open);
        }}
      >
        <summary>
          <span className="details-strip-title">Request details</span>
          <span className="muted small">{detailsHint}</span>
        </summary>
        <div className="details-strip-body">
          <section>
            <h3>Request</h3>
            <dl className="kv">
              <dt>Request ID</dt><dd>#{detail.id}</dd>
              <dt>Method</dt><dd>{detail.method}</dd>
              <dt>Endpoint</dt><dd><code>{detail.endpoint}</code></dd>
              <dt>Status</dt><dd><span className={statusClass(detail.status_code)}>{detail.status_code || "ERR"}</span></dd>
              <dt>Provider</dt><dd>{detail.provider || "—"}</dd>
              <dt>Model</dt><dd>{detail.model || "—"}</dd>
              <dt>Harness</dt><dd>{detail.harness || "—"}</dd>
              <dt>Session</dt><dd>{detail.session_key || "unassigned"}</dd>
              <dt>Started</dt><dd>{formatTimestamp(detail.started_at)}</dd>
              <dt>Completed</dt><dd>{formatTimestamp(detail.completed_at)}</dd>
              <dt>Duration</dt><dd>{formatDuration(detail.started_at, detail.completed_at)}</dd>
              <dt>Parser</dt><dd>{detail.parser || "—"}</dd>
              <dt>Request content type</dt><dd>{detail.request_content_type || "—"}</dd>
              <dt>Response content type</dt><dd>{detail.response_content_type || "—"}</dd>
              <dt>Streamed</dt><dd>{detail.streamed ? "yes" : "no"}</dd>
              <dt>Incomplete</dt><dd>{detail.incomplete ? "yes" : "no"}</dd>
            </dl>
          </section>

          <section>
            <h3>Tokens & cost</h3>
            <dl className="kv">
              <dt>Input</dt>
              <dd>
                {formatTokens(detail.input_tokens)}
                {detail.input_tokens !== undefined && detail.cached_input_tokens !== undefined && (
                  <> (cached {formatTokens(detail.cached_input_tokens)} + non-cached {formatTokens(Math.max(0, detail.input_tokens - detail.cached_input_tokens))})</>
                )}
              </dd>
              <dt>Output</dt>
              <dd>
                {formatTokens(detail.output_tokens)}
                {detail.output_tokens !== undefined && detail.reasoning_tokens !== undefined && (
                  <> (completion {formatTokens(Math.max(0, detail.output_tokens - detail.reasoning_tokens))} + reasoning {formatTokens(detail.reasoning_tokens)})</>
                )}
              </dd>
              <dt>Total</dt><dd>{formatTokens(detail.total_tokens)}</dd>
              {detail.cache_read_tokens !== undefined &&
                detail.cache_read_tokens !== detail.cached_input_tokens && (
                  <>
                    <dt>Cache read</dt><dd>{formatTokens(detail.cache_read_tokens)}</dd>
                  </>
                )}
              {detail.cache_write_tokens !== undefined && detail.cache_write_tokens > 0 && (
                <>
                  <dt>Cache write</dt><dd>{formatTokens(detail.cache_write_tokens)}</dd>
                </>
              )}
              <dt>Cost</dt><dd>{formatCost(detail.cost_amount)}</dd>
              <dt>Cost source</dt><dd>{detail.cost_source || "unavailable"}</dd>
            </dl>
            {hasUsageDetails && (
              <details className="detail-disclosure">
                <summary>Usage & cost details</summary>
                {detail.usage_json && (
                  <div className="detail-section">
                    <h3>Usage data</h3>
                    <JSONView value={detail.usage_json} />
                  </div>
                )}
                {detail.cost_details_json && (
                  <div className="detail-section">
                    <h3>Cost explanation</h3>
                    <JSONView value={detail.cost_details_json} />
                  </div>
                )}
                {detail.pricing_snapshot_json && (
                  <div className="detail-section">
                    <h3>Pricing snapshot</h3>
                    <JSONView value={detail.pricing_snapshot_json} />
                  </div>
                )}
              </details>
            )}
          </section>

          <section className="details-headers">
            <h3>Extracted headers</h3>
            <ExtractedHeaders value={detail.metadata_json} />
          </section>
        </div>
      </details>

      <section className="pane">
        <div className="pane-head">
          <h2>{paneMode === "conversation" ? "Conversation" : "Payload"}</h2>
          <div className="segmented">
            <button
              className={paneMode === "conversation" ? "active" : ""}
              onClick={() => setPaneMode("conversation")}
              disabled={!hasConversation}
              title={hasConversation ? "Show conversation" : "No parsed conversation for this request"}
            >
              Conversation
            </button>
            <button
              className={paneMode === "payload" ? "active" : ""}
              onClick={() => setPaneMode("payload")}
            >
              Payload
            </button>
          </div>
        </div>
        {paneMode === "conversation" ? (
          <ConversationTree
            roots={roots}
            selectedNodeId={selectedNodeId}
            selectedRequestIds={[]}
            showSourceRequest={false}
            onSelect={(node) => setSelectedNodeId(node.id)}
          />
        ) : (
          <div className="drawer-body">
            <PayloadView
              requestBody={detail.request_body}
              responseBody={detail.response_body}
              streamed={detail.streamed}
              parser={detail.parser}
              rawResponseBody={detail.raw_response_body}
            />
          </div>
        )}
      </section>
    </main>
  );
}

function inspectorNote(paneMode: PaneMode, detail: RequestDetail): string | null {
  if (paneMode === "conversation") {
    return null;
  }
  if (!detail.streamed) {
    return "Payload from this request and response. Chat completions are pretty-printed; other formats are shown raw.";
  }
  if (detail.parser === "openai_chat") {
    return "Payload from this request and reconstructed final response. Chat completions are pretty-printed; other formats are shown raw.";
  }
  return "Payload from this request and raw decoded streamed response. The configured parser does not reconstruct streams.";
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="stat">
      <div className="stat-label">{label}</div>
      <div className="stat-value">{value}</div>
    </div>
  );
}
