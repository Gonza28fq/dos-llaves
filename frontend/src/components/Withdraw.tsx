import { useState } from "react";

import { ada, EXPLORER, ownerSignedWithdrawal, type Session } from "../chain.js";
import { guardian, type ReviewOutcome } from "../guardian.js";
import { type Key, useI18n } from "../i18n.js";
import { useVaults } from "./Vaults.js";

type Step = "build" | "owner" | "guardian" | "chain";
const STEPS: [Step, Key][] = [
  ["build", "stepBuild"],
  ["owner", "stepOwner"],
  ["guardian", "stepGuardian"],
  ["chain", "stepChain"],
];

export function Withdraw(props: { session: Session; paused: boolean; onTrace: (id: string) => void }) {
  const { t } = useI18n();
  const { vaults } = useVaults(props.session);
  const [ref, setRef] = useState("");
  const [destination, setDestination] = useState("");
  const [reason, setReason] = useState("");
  const [step, setStep] = useState<Step | null>(null);
  const [failed, setFailed] = useState<Step | null>(null);
  const [error, setError] = useState("");
  const [outcome, setOutcome] = useState<ReviewOutcome | null>(null);

  const open = (vaults ?? []).filter((v) => Date.now() > v.datum.unlockAt);
  const vault = open.find((v) => `${v.utxo.input.txHash}#${v.utxo.input.outputIndex}` === ref);

  const go = async () => {
    if (!vault) return;
    setError("");
    setOutcome(null);
    setFailed(null);
    let current: Step = "build";
    try {
      setStep("build");
      // Building already evaluates the script locally: a paused protocol or a
      // locked vault fails here, before the wallet is asked anything.
      current = "owner";
      setStep("owner");
      const partial = await ownerSignedWithdrawal(props.session, vault, destination.trim());
      current = "guardian";
      setStep("guardian");
      const result = await guardian.review(partial, reason);
      setOutcome(result);
      if (!result.approved || !result.submitted) {
        setFailed("guardian");
        return;
      }
      setStep("chain");
    } catch (e) {
      setFailed(current);
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const state = (s: Step) => {
    if (failed === s) return "fail";
    if (!step) return "";
    const i = STEPS.findIndex(([x]) => x === s);
    const j = STEPS.findIndex(([x]) => x === step);
    if (i < j || (s === "chain" && step === "chain")) return "done";
    return i === j ? "active" : "";
  };

  return (
    <div className="grid">
      <section className="card">
        <h2>{t("withdrawTitle")}</h2>
        <label>
          {t("vault")}
          <select value={ref} onChange={(e) => setRef(e.target.value)}>
            <option value="">{t("chooseVault")}</option>
            {open.map((v) => {
              const r = `${v.utxo.input.txHash}#${v.utxo.input.outputIndex}`;
              return (
                <option key={r} value={r}>
                  {ada(v.lovelace)} ₳ · {r.slice(0, 10)}…
                </option>
              );
            })}
          </select>
        </label>
        <label>
          {t("destination")}
          <input value={destination} onChange={(e) => setDestination(e.target.value)} placeholder="addr_test1…" />
        </label>
        <label>
          {t("reason")}
          <input value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} placeholder={t("reasonHint")} />
        </label>
        <button disabled={!vault || !destination.startsWith("addr_test1") || props.paused || (step !== null && !failed && step !== "chain")} onClick={go}>
          {t("requestWithdraw")}
        </button>
      </section>

      <section className="card">
        <ol className="steps">
          {STEPS.map(([s, label]) => (
            <li key={s} className={state(s)}>
              <span className="bullet" /> {t(label)}
            </li>
          ))}
        </ol>
        {outcome && (
          <div className={`verdict ${outcome.approved && outcome.submitted ? "ok" : "bad"}`}>
            <strong>{outcome.approved && outcome.submitted ? t("approved") : t("rejected")}</strong>
            <p>{outcome.summary}</p>
            {outcome.failedStep && (
              <p>
                {t("failedAt")}: <code>{outcome.failedStep}</code>
              </p>
            )}
            <div className="row">
              <button className="ghost" onClick={() => props.onTrace(outcome.reviewId)}>
                {t("viewTrace")}
              </button>
              {outcome.submitted && outcome.txHash && (
                <a href={EXPLORER + outcome.txHash} target="_blank" rel="noreferrer">
                  {t("txOnChain")}
                </a>
              )}
            </div>
          </div>
        )}
        {error && (
          <p className="err">
            {t("error")}: {error}
          </p>
        )}
      </section>
    </div>
  );
}
