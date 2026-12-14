// SPDX-FileCopyrightText: 2026 Viktor Ostashevskyi <ostash@ostash.kiev.ua>
// SPDX-License-Identifier: GPL-3.0-only

import { useEffect, useState } from "react";
import { api } from "./api";
import { JSONView } from "./JSONView";
import { CopyButton } from "./CopyButton";
import type { RequestBodies } from "./types";

type Props = {
  requestId: number;
  // Changing refreshKey fetches the bodies again.
  refreshKey?: number;
  streamed: boolean;
  parser: string;
};

// PayloadView fetches the request and response bodies itself: the request
// detail leaves them out, so the conversation view never downloads them.
export function PayloadView({ requestId, refreshKey, streamed, parser }: Props) {
  const [bodies, setBodies] = useState<RequestBodies | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    setError("");
    api
      .requestBodies(requestId)
      .then((b) => {
        if (!cancelled) setBodies(b);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [requestId, refreshKey]);

  if (error) return <div className="error-box">{error}</div>;
  if (!bodies) return <div className="empty">Loading payload…</div>;
  return (
    <PayloadSections
      requestBody={bodies.request_body}
      responseBody={bodies.response_body}
      rawResponseBody={bodies.raw_response_body}
      streamed={streamed}
      parser={parser}
    />
  );
}

function PayloadSections({
  requestBody,
  responseBody,
  streamed,
  parser,
  rawResponseBody
}: {
  requestBody?: string;
  responseBody?: string;
  streamed: boolean;
  parser: string;
  rawResponseBody?: string;
}) {
  return (
    <>
      <section>
        <h3>Request body</h3>
        <PayloadBody value={requestBody} pretty={isChatRequest(requestBody)} />
      </section>
      <section>
        <h3>{responseLabel(streamed, parser)}</h3>
        <PayloadBody value={responseBody} pretty={isChatResponse(responseBody)} />
      </section>
      {rawResponseBody && (
        <section>
          <h3>Fallback raw decoded stream</h3>
          <RawPayload value={rawResponseBody} />
        </section>
      )}
    </>
  );
}

function PayloadBody({ value, pretty }: { value?: string; pretty: boolean }) {
  if (pretty) {
    return <JSONView value={value} />;
  }
  return <RawPayload value={value} />;
}

function RawPayload({ value }: { value?: string }) {
  return (
    <div className="payload-frame">
      <CopyButton text={value} />
      <pre className="payload">{value || "—"}</pre>
    </div>
  );
}

function responseLabel(streamed: boolean, parser: string): string {
  if (!streamed) return "Response body";
  if (parser === "openai_chat") return "Reconstructed final response";
  return "Raw streamed response";
}

function isChatRequest(value?: string): boolean {
  if (!value) return false;
  try {
    const parsed = JSON.parse(value) as { messages?: unknown };
    return Array.isArray(parsed.messages);
  } catch {
    return false;
  }
}

function isChatResponse(value?: string): boolean {
  if (!value) return false;
  try {
    const parsed = JSON.parse(value) as { choices?: unknown };
    return Array.isArray(parsed.choices);
  } catch {
    return false;
  }
}
