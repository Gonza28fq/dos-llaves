import { useEffect, useState } from "react";

import { ada, EXPLORER, type Session } from "../chain.js";
import { type AgentCard, type AiStep, guardian, type Review, type ReviewDetail } from "../guardian.js";
import { type Key, useI18n } from "../i18n.js";

const STEP_LABEL: Record<AiStep["kind"], Key> = {
  context: "agentContext",
  turn: "agentTurn",
  tool_call: "agentToolCall",
  tool_result: "agentToolResult",
};

/** One step of the agent's run: a header line and, when useful, its JSON. */
function AgentStep({ step }: { step: AiStep }) {
  const { t } = useI18n();
  const d = step.data as Record<string, any>;
  let summary = "";
  let body: unknown = null;
  if (step.kind === "context") {
    summary = [d.model ?? d.reviewer, d.effort && `effort ${d.effort}`, d.promptVersion, d.promptSha256 && `sha256 ${String(d.promptSha256).slice(0, 12)}…`, d.tools && `tools: ${(d.tools as string[]).join(", ") || "—"}`]
      .filter(Boolean)
      .join(" · ");
    body = d.input;
  } else if (step.kind === "turn") {
    summary = `#${d.turn} · ${d.stopReason} · ${d.inputTokens}→${d.outputTokens} tok${d.cacheReadTokens ? ` (cache ${d.cacheReadTokens})` : ""}`;
  } else if (step.kind === "tool_call") {
    summary = step.name ?? "";
    body = d.input && Object.keys(d.input).length ? d.input : null;
  } else {
    summary = `${step.name} ${d.ok === false ? "✕" : "✓"}`;
    body = d.ok === false ? d.error : d.output;
  }
  return (
    <li className={`agent-${step.kind}${d.ok === false ? " fail" : ""}`}>
      <div>
        <strong>{t(STEP_LABEL[step.kind])}</strong> <span className="muted">{summary}</span>
      </div>
      {body !== null && body !== undefined && <pre>{JSON.stringify(body, null, 2)}</pre>}
    </li>
  );
}

function AgentCardView() {
  const { t } = useI18n();
  const [card, setCard] = useState<AgentCard | null>(null);
  useEffect(() => {
    guardian.agent().then(setCard).catch(() => setCard(null));
  }, []);
  if (!card) return null;
  return (
    <section className="card">
      <h2>🤖 {t("agentCard")}</h2>
      <p className="muted">{t("agentCardIntro")}</p>
      <p>
        <code>{card.model ?? card.reviewer}</code>
        {card.effort && <> · effort <code>{card.effort}</code></>}
        {card.promptVersion && <> · <code>{card.promptVersion}</code></>}
        {card.maxTurns && <> · max {card.maxTurns} turns</>}
      </p>
      {card.promptSha256 && <p className="muted hash-line">sha256 {card.promptSha256}</p>}
      {card.tools && (
        <ul className="calls">
          {card.tools.map((tool) => (
            <li key={tool.name}>
              <code>{tool.name}</code> — {tool.description}
            </li>
          ))}
        </ul>
      )}
      {card.system && (
        <details>
          <summary>{t("showPrompt")}</summary>
          <pre>{card.system}</pre>
        </details>
      )}
    </section>
  );
}

export function Audit(props: { session: Session; openId: string | null; onOpen: (id: string | null) => void }) {
  const { t } = useI18n();
  const [reviews, setReviews] = useState<Review[] | null>(null);
  const [detail, setDetail] = useState<ReviewDetail | null>(null);

  useEffect(() => {
    guardian.reviews(props.session.pkh).then(setReviews).catch(() => setReviews([]));
  }, [props.session]);

  useEffect(() => {
    setDetail(null);
    if (props.openId) guardian.review_(props.openId).then(setDetail).catch(() => setDetail(null));
  }, [props.openId]);

  if (props.openId && detail) {
    const r = detail.review;
    return (
      <section className="card">
        <button className="ghost" onClick={() => props.onOpen(null)}>
          ← {t("back")}
        </button>
        <h2>
          {r.status} {r.lovelace && <>· {ada(r.lovelace)} ₳</>}
        </h2>
        <p className={detail.integrity.ok ? "ok" : "err"}>
          {detail.integrity.ok ? `🔗 ${t("integrityOk")}` : `⚠ ${t("integrityBad")} #${detail.integrity.firstBadEvent}`}
        </p>
        {r.txHash && r.status === "submitted" && (
          <a href={EXPLORER + r.txHash} target="_blank" rel="noreferrer">
            {t("txOnChain")}
          </a>
        )}
        <ol className="trace">
          {detail.trace.map((e) => (
            <li key={e.seq} className={e.outcome}>
              <span className="seq">{e.seq}</span>
              <span className="step">{e.step}</span>
              <span className="detail">{JSON.stringify(e.detail)}</span>
              <span className="hash" title={e.hash}>{e.hash.slice(0, 10)}</span>
            </li>
          ))}
        </ol>
        {detail.aiCalls.length > 0 && (
          <>
            <h3>{t("aiCalls")}</h3>
            {detail.aiCalls.map((a, i) => (
              <p key={i} className="muted">
                {a.reviewer}
                {a.model ? ` (${a.model})` : ""} · {a.approve ? "✓" : "✕"} · {a.risk} · {a.rationale}
                {a.inputTokens !== undefined && ` · ${a.inputTokens}→${a.outputTokens} tok`}
                {a.turns !== undefined && ` · ${a.turns} turns, ${a.toolCalls} tools`}
                {a.promptVersion && ` · ${a.promptVersion}`} · {a.durationMs} ms
              </p>
            ))}
          </>
        )}
        {detail.aiSteps?.length > 0 && (
          <>
            <h3>{t("agentRun")}</h3>
            <ol className="agent-run">
              {detail.aiSteps.map((s) => (
                <AgentStep key={s.seq} step={s} />
              ))}
            </ol>
          </>
        )}
        <h3>{t("chainCalls")}</h3>
        <ul className="calls">
          {detail.chainCalls.map((c, i) => (
            <li key={i} className={c.ok ? "" : "fail"}>
              <code>{c.method}</code> {c.args.map(String).join(", ")} · {c.durationMs} ms
              {c.error && <span className="err"> · {c.error}</span>}
            </li>
          ))}
        </ul>
      </section>
    );
  }

  return (
    <div className="grid">
    <section className="card">
      <h2>{t("auditTitle")}</h2>
      <p className="muted">{t("auditIntro")}</p>
      {reviews?.length === 0 && <p className="muted">{t("noReviews")}</p>}
      <ul className="reviews">
        {reviews?.map((r) => (
          <li key={r.id} onClick={() => props.onOpen(r.id)}>
            <span className={`pill ${r.status === "submitted" ? "ok" : r.status === "rejected" ? "bad" : ""}`}>{r.status}</span>
            <span>{r.lovelace ? `${ada(r.lovelace)} ₳` : "—"}</span>
            <span className="muted">{new Date(r.createdAt).toLocaleString()}</span>
            <span className="muted ellipsis">{r.reason}</span>
          </li>
        ))}
      </ul>
    </section>
    <AgentCardView />
    </div>
  );
}
