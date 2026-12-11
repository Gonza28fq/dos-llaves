import { useEffect, useState } from "react";

import { ada, EXPLORER, type Session } from "../chain.js";
import { guardian, type Review, type ReviewDetail } from "../guardian.js";
import { useI18n } from "../i18n.js";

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
                {a.inputTokens !== undefined && ` · ${a.inputTokens}→${a.outputTokens} tok`} · {a.durationMs} ms
              </p>
            ))}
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
  );
}
