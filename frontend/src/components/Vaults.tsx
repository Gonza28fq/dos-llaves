import { useCallback, useEffect, useState } from "react";
import type { Vault } from "dos-llaves-off-chain";

import { ada, deposit, escape, EXPLORER, type Session } from "../chain.js";
import { useI18n } from "../i18n.js";

const fmt = (ms: number) => new Date(ms).toLocaleString();

export function useVaults(session: Session) {
  const [vaults, setVaults] = useState<Vault[] | null>(null);
  const reload = useCallback(async () => {
    setVaults(await session.contract.listVaults(session.pkh));
  }, [session]);
  useEffect(() => {
    reload().catch(() => setVaults([]));
  }, [reload]);
  return { vaults, reload };
}

export function Vaults({ session }: { session: Session }) {
  const { t } = useI18n();
  const { vaults, reload } = useVaults(session);
  const [amount, setAmount] = useState("10");
  const [unlock, setUnlock] = useState(() => new Date(Date.now() + 5 * 60_000).toISOString().slice(0, 16));
  const [escapeDays, setEscapeDays] = useState("30");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string; tx?: string } | null>(null);

  const run = async (fn: () => Promise<string>) => {
    setBusy(true);
    setMsg(null);
    try {
      const tx = await fn();
      setMsg({ ok: true, text: "✓", tx });
      setTimeout(reload, 20_000);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const now = Date.now();
  return (
    <div className="grid">
      <section className="card">
        <h2>{t("vaultsTitle")}</h2>
        {vaults === null && <p className="muted">{t("working")}</p>}
        {vaults?.length === 0 && <p className="muted">{t("noVaults")}</p>}
        <ul className="vaults">
          {vaults?.map((v) => {
            const open = now > v.datum.unlockAt;
            const canEscape = now > v.datum.escapeAt;
            return (
              <li key={`${v.utxo.input.txHash}#${v.utxo.input.outputIndex}`}>
                <div className="amount">{ada(v.lovelace)} ₳</div>
                <div className="meta">
                  <span className={`pill ${open ? "ok" : ""}`}>{open ? t("open") : t("locked")}</span>
                  <span>{t("opensAt")} {fmt(v.datum.unlockAt)}</span>
                  <span>{t("escapeAt")} {fmt(v.datum.escapeAt)}</span>
                </div>
                {canEscape && (
                  <button className="ghost" disabled={busy} onClick={() => run(() => escape(session, v))}>
                    {t("escapeNow")}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      <section className="card">
        <h2>{t("newVault")}</h2>
        <label>
          {t("amountAda")}
          <input type="number" min="2" step="1" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </label>
        <label>
          {t("unlockAt")}
          <input type="datetime-local" value={unlock} onChange={(e) => setUnlock(e.target.value)} />
        </label>
        <label>
          {t("escapeAfter")}
          <input type="number" min="0" step="1" value={escapeDays} onChange={(e) => setEscapeDays(e.target.value)} />
        </label>
        <button
          disabled={busy || Number(amount) < 2}
          onClick={() => run(() => deposit(session, amount, new Date(unlock).getTime(), Number(escapeDays)))}
        >
          {busy ? t("working") : t("create")}
        </button>
        {msg && (
          <p className={msg.ok ? "ok" : "err"}>
            {msg.text}{" "}
            {msg.tx && (
              <a href={EXPLORER + msg.tx} target="_blank" rel="noreferrer">
                {t("txOnChain")}
              </a>
            )}
          </p>
        )}
      </section>
    </div>
  );
}
