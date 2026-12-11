import { useState } from "react";

import { connect, installedWallets, type Session } from "../chain.js";
import type { GuardianConfig } from "../guardian.js";
import { useI18n } from "../i18n.js";

export function Header(props: {
  config: GuardianConfig | null;
  session: Session | null;
  onSession: (s: Session | null) => void;
}) {
  const { t, lang, setLang } = useI18n();
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState("");
  const wallets = picking ? installedWallets() : [];

  const pick = async (id: string) => {
    if (!props.config) return;
    setError("");
    try {
      props.onSession(await connect(id, props.config));
      setPicking(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <header className="top">
      <div className="brand">
        <span className="dot" /> Dos Llaves
      </div>
      <div className="right">
        <span className={`pill ${props.config ? "ok" : "bad"}`}>
          {props.config ? t("guardianOnline") : "…"}
        </span>
        <button className="ghost" onClick={() => setLang(lang === "es" ? "en" : "es")} aria-label="language">
          {lang === "es" ? "EN" : "ES"}
        </button>
        {props.session ? (
          <button className="ghost" onClick={() => props.onSession(null)} title={props.session.address}>
            {props.session.walletName} · {props.session.address.slice(0, 12)}… ✕
          </button>
        ) : (
          <button disabled={!props.config} onClick={() => setPicking(!picking)}>
            {t("connect")}
          </button>
        )}
      </div>
      {picking && (
        <div className="picker">
          {wallets.length === 0 && <p>{t("noWallets")}</p>}
          {wallets.map((w) => (
            <button key={w.id} className="wallet" onClick={() => pick(w.id)}>
              <img src={w.icon} alt="" /> {w.name}
            </button>
          ))}
          {error && <p className="err">{error}</p>}
        </div>
      )}
    </header>
  );
}
