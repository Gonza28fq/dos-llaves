import { useEffect, useState } from "react";

import { ada, lovelace, type Session } from "../chain.js";
import { guardian } from "../guardian.js";
import { useI18n } from "../i18n.js";

const toHex = (s: string) => Array.from(new TextEncoder().encode(s), (b) => b.toString(16).padStart(2, "0")).join("");

export function PolicyForm({ session }: { session: Session }) {
  const { t } = useI18n();
  const [daily, setDaily] = useState("1000");
  const [newMax, setNewMax] = useState("100");
  const [allow, setAllow] = useState("");
  const [note, setNote] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    guardian
      .owner(session.pkh)
      .then(({ policy }) => {
        setDaily(ada(policy.dailyLimitLovelace).replace(/[^\d.]/g, ""));
        setNewMax(ada(policy.newDestinationMaxLovelace).replace(/[^\d.]/g, ""));
        setAllow(policy.allowlist.join("\n"));
        setNote(policy.note);
      })
      .catch(() => {});
  }, [session]);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      const message = {
        action: "dos-llaves/set-policy",
        owner: session.pkh,
        policy: {
          dailyLimitLovelace: lovelace(daily).toString(),
          newDestinationMaxLovelace: lovelace(newMax).toString(),
          allowlist: allow.split("\n").map((s) => s.trim()).filter(Boolean),
          note,
        },
        signedAt: new Date().toISOString(),
      };
      const payload = toHex(JSON.stringify(message));
      // CIP-8: the wallet shows the message and signs it with the owner's key.
      const signature = await session.wallet.signData(payload, session.address, false);
      await guardian.setPolicy(payload, signature, session.address);
      setMsg({ ok: true, text: t("saved") });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card narrow">
      <h2>{t("policyTitle")}</h2>
      <p className="muted">{t("policyIntro")}</p>
      <label>
        {t("dailyLimit")}
        <input type="number" min="0" value={daily} onChange={(e) => setDaily(e.target.value)} />
      </label>
      <label>
        {t("newDestMax")}
        <input type="number" min="0" value={newMax} onChange={(e) => setNewMax(e.target.value)} />
      </label>
      <label>
        {t("allowlist")}
        <textarea rows={3} value={allow} onChange={(e) => setAllow(e.target.value)} placeholder="addr_test1…" />
      </label>
      <label>
        {t("note")}
        <textarea rows={3} maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} />
      </label>
      <button disabled={busy} onClick={save}>
        {busy ? t("working") : t("signPolicy")}
      </button>
      {msg && <p className={msg.ok ? "ok" : "err"}>{msg.text}</p>}
    </section>
  );
}
