import { useEffect, useState } from "react";

import { type Session } from "./chain.js";
import { Audit } from "./components/Audit.js";
import { Header } from "./components/Header.js";
import { PolicyForm } from "./components/PolicyForm.js";
import { Vaults } from "./components/Vaults.js";
import { Withdraw } from "./components/Withdraw.js";
import { guardian, type GuardianConfig } from "./guardian.js";
import { type Key, useI18n } from "./i18n.js";

type Tab = "vaults" | "withdraw" | "policy" | "audit";
const TABS: [Tab, Key][] = [
  ["vaults", "tabVaults"],
  ["withdraw", "tabWithdraw"],
  ["policy", "tabPolicy"],
  ["audit", "tabAudit"],
];

export default function App() {
  const { t } = useI18n();
  const [config, setConfig] = useState<GuardianConfig | null>(null);
  const [offline, setOffline] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [tab, setTab] = useState<Tab>("vaults");
  const [openReview, setOpenReview] = useState<string | null>(null);

  // The guardian may start after the page: keep asking until it answers.
  useEffect(() => {
    let stop = false;
    const load = async () => {
      try {
        const c = await guardian.config();
        if (!stop) {
          setConfig(c);
          setOffline(false);
        }
      } catch {
        if (!stop) {
          setOffline(true);
          setTimeout(load, 3000);
        }
      }
    };
    load();
    return () => {
      stop = true;
    };
  }, []);

  const showTrace = (id: string) => {
    setOpenReview(id);
    setTab("audit");
  };

  return (
    <div className="shell">
      <Header config={config} session={session} onSession={setSession} />
      {offline && <p className="banner warn">{t("guardianOffline")}</p>}
      {config?.paused && <p className="banner warn">{t("paused")}</p>}

      {!session ? (
        <section className="hero">
          <div className="keys" aria-hidden>
            <span className="key k1" />
            <span className="key k2" />
          </div>
          <h1>Dos Llaves</h1>
          <p>{t("tagline")}</p>
          <p className="muted">{t("connectFirst")}</p>
        </section>
      ) : (
        <>
          <nav className="tabs">
            {TABS.map(([id, label]) => (
              <button key={id} className={tab === id ? "on" : ""} onClick={() => setTab(id)}>
                {t(label)}
              </button>
            ))}
          </nav>
          <main>
            {tab === "vaults" && <Vaults session={session} />}
            {tab === "withdraw" && <Withdraw session={session} paused={!!config?.paused} onTrace={showTrace} />}
            {tab === "policy" && <PolicyForm session={session} />}
            {tab === "audit" && <Audit session={session} openId={openReview} onOpen={setOpenReview} />}
          </main>
        </>
      )}
      <footer className="muted">
        preprod · vault {config?.vaultAddress.slice(0, 22)}… · guardian {config?.guardian.slice(0, 10)}… · AI {config?.reviewer}
      </footer>
    </div>
  );
}
