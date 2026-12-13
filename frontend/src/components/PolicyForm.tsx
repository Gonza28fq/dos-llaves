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
  const [frozen, setFrozen] = useState(false);
  const [linked, setLinked] = useState(false);
  const [tg, setTg] = useState<{ enabled: boolean; bot: string | null } | null>(null);
  const [code, setCode] = useState("");
  const [tgMsg, setTgMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const load = () =>
    guardian
      .owner(session.pkh)
      .then(({ policy, frozenAt, telegramLinked }) => {
        setFrozen(Boolean(frozenAt));
        setLinked(telegramLinked);
        setDaily(ada(policy.dailyLimitLovelace).replace(/[^\d.]/g, ""));
        setNewMax(ada(policy.newDestinationMaxLovelace).replace(/[^\d.]/g, ""));
        setAllow(policy.allowlist.join("\n"));
        setNote(policy.note);
      })
      .catch(() => {});

  useEffect(() => {
    load();
    guardian.telegram().then(setTg).catch(() => setTg(null));
  }, [session]);

  // Same CIP-8 flow as the policy: the wallet signs a JSON message naming the
  // owner and the one-time code the bot gave the chat.
  const link = async () => {
    setBusy(true);
    setTgMsg(null);
    try {
      const message = { action: "dos-llaves/link-telegram", owner: session.pkh, code: code.trim(), signedAt: new Date().toISOString() };
      const payload = toHex(JSON.stringify(message));
      const signature = await session.wallet.signData(payload, session.address, false);
      await guardian.linkTelegram(payload, signature, session.address);
      setTgMsg({ ok: true, text: t("telegramLinked") });
      setCode("");
      setLinked(true);
    } catch (e) {
      setTgMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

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
      setFrozen(false);
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid">
    <section className="card">
      {frozen && <p className="banner warn">⛔ {t("frozenBanner")}</p>}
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

    <section className="card">
      <h2>✈ {t("telegramTitle")}</h2>
      <p className="muted">{t("telegramIntro")}</p>
      {!tg?.enabled ? (
        <p className="muted">{t("telegramOff")}</p>
      ) : (
        <>
          {linked && <p className="ok">✓ {t("telegramLinked")}</p>}
          <ol className="howto">
            <li>
              {t("telegramStep1")}{" "}
              {tg.bot ? (
                <a href={`https://t.me/${tg.bot}`} target="_blank" rel="noreferrer">@{tg.bot}</a>
              ) : null}
            </li>
            <li>
              <label>
                {t("telegramCode")}
                <input inputMode="numeric" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ""))} placeholder="123456" />
              </label>
            </li>
          </ol>
          <button disabled={busy || code.length !== 6} onClick={link}>
            {busy ? t("working") : t("telegramLink")}
          </button>
          {tgMsg && <p className={tgMsg.ok ? "ok" : "err"}>{tgMsg.text}</p>}
        </>
      )}
    </section>
    </div>
  );
}
