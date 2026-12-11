import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

// Spanish / English. Every key exists in both dictionaries (a test checks it).

const es = {
  tagline: "Tu plata sale con dos firmas: la tuya y la del guardián.",
  connect: "Conectar billetera",
  noWallets: "No encontramos billeteras CIP-30. Instalá Lace, Eternl, Vespr o Yoroi y recargá.",
  disconnect: "Desconectar",
  network: "Red",
  guardianOnline: "Guardián en línea",
  guardianOffline: "El guardián no responde. ¿Está corriendo `just -f guardian/Justfile dev`?",
  paused: "Pausado: el camino con guardián está deshabilitado; el escape sigue disponible.",
  tabVaults: "Cajas",
  tabWithdraw: "Retirar",
  tabPolicy: "Política",
  tabAudit: "Auditoría",
  connectFirst: "Conectá tu billetera para empezar.",
  vaultsTitle: "Tus cajas",
  noVaults: "Todavía no tenés cajas.",
  newVault: "Nueva caja",
  amountAda: "Monto (ADA)",
  unlockAt: "Se abre el",
  escapeAfter: "Escape sin guardián después de (días)",
  create: "Crear caja",
  opensAt: "abre",
  escapeAt: "escape",
  open: "abierta",
  locked: "cerrada",
  escapeNow: "Escapar sin guardián",
  withdrawTitle: "Retiro con dos llaves",
  vault: "Caja",
  chooseVault: "Elegí una caja abierta",
  destination: "Dirección de destino",
  reason: "Motivo (lo lee el guardián)",
  reasonHint: "Ej.: alquiler de diciembre",
  requestWithdraw: "Firmar y pedir al guardián",
  stepBuild: "Armar la transacción",
  stepOwner: "Tu firma (billetera)",
  stepGuardian: "Revisión del guardián",
  stepChain: "En la cadena",
  approved: "Aprobado y enviado",
  rejected: "Rechazado",
  failedAt: "Falló el chequeo",
  viewTrace: "Ver la traza",
  policyTitle: "Tu política",
  policyIntro: "Límites que el guardián aplica a tus retiros. Solo vos podés cambiarlos: se firman con tu billetera (CIP-8).",
  dailyLimit: "Límite diario (ADA)",
  newDestMax: "Máximo a destinos nuevos (ADA)",
  allowlist: "Destinos de confianza (uno por línea)",
  note: "Qué es normal para vos (lo lee el revisor IA)",
  signPolicy: "Firmar y guardar",
  saved: "Guardado",
  auditTitle: "Auditoría",
  auditIntro: "Cada pedido deja una traza encadenada con hashes: si alguien edita un paso, se rompe la cadena.",
  noReviews: "Sin pedidos todavía.",
  integrityOk: "Cadena de hashes íntegra",
  integrityBad: "¡Traza alterada! Primer evento inválido:",
  chainCalls: "Llamadas a la blockchain",
  aiCalls: "Revisión IA",
  back: "Volver",
  working: "Trabajando…",
  error: "Error",
  txOnChain: "Ver en el explorador",
};

const en: typeof es = {
  tagline: "Your money leaves with two signatures: yours and the guardian's.",
  connect: "Connect wallet",
  noWallets: "No CIP-30 wallets found. Install Lace, Eternl, Vespr or Yoroi and reload.",
  disconnect: "Disconnect",
  network: "Network",
  guardianOnline: "Guardian online",
  guardianOffline: "The guardian is not responding. Is `just -f guardian/Justfile dev` running?",
  paused: "Paused: the guardian path is disabled; escape is still available.",
  tabVaults: "Vaults",
  tabWithdraw: "Withdraw",
  tabPolicy: "Policy",
  tabAudit: "Audit",
  connectFirst: "Connect your wallet to start.",
  vaultsTitle: "Your vaults",
  noVaults: "You have no vaults yet.",
  newVault: "New vault",
  amountAda: "Amount (ADA)",
  unlockAt: "Opens on",
  escapeAfter: "Escape without guardian after (days)",
  create: "Create vault",
  opensAt: "opens",
  escapeAt: "escape",
  open: "open",
  locked: "locked",
  escapeNow: "Escape without guardian",
  withdrawTitle: "Two-key withdrawal",
  vault: "Vault",
  chooseVault: "Choose an open vault",
  destination: "Destination address",
  reason: "Reason (the guardian reads it)",
  reasonHint: "e.g. December rent",
  requestWithdraw: "Sign and ask the guardian",
  stepBuild: "Build the transaction",
  stepOwner: "Your signature (wallet)",
  stepGuardian: "Guardian review",
  stepChain: "On chain",
  approved: "Approved and submitted",
  rejected: "Rejected",
  failedAt: "Failed check",
  viewTrace: "View trace",
  policyTitle: "Your policy",
  policyIntro: "Limits the guardian applies to your withdrawals. Only you can change them: they are signed with your wallet (CIP-8).",
  dailyLimit: "Daily limit (ADA)",
  newDestMax: "Max to new destinations (ADA)",
  allowlist: "Trusted destinations (one per line)",
  note: "What is normal for you (read by the AI reviewer)",
  signPolicy: "Sign and save",
  saved: "Saved",
  auditTitle: "Audit",
  auditIntro: "Every request leaves a hash-chained trace: editing any step breaks the chain.",
  noReviews: "No requests yet.",
  integrityOk: "Hash chain intact",
  integrityBad: "Trace tampered! First invalid event:",
  chainCalls: "Blockchain calls",
  aiCalls: "AI review",
  back: "Back",
  working: "Working…",
  error: "Error",
  txOnChain: "View in explorer",
};

export const dictionaries = { es, en };
export type Lang = keyof typeof dictionaries;
export type Key = keyof typeof es;

const I18n = createContext<{ lang: Lang; setLang: (l: Lang) => void; t: (k: Key) => string }>({
  lang: "es",
  setLang: () => {},
  t: (k) => es[k],
});

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLang] = useState<Lang>(() =>
    localStorage.getItem("lang") === "en" ? "en" : "es",
  );
  useEffect(() => {
    localStorage.setItem("lang", lang);
    document.documentElement.lang = lang;
  }, [lang]);
  return (
    <I18n.Provider value={{ lang, setLang, t: (k) => dictionaries[lang][k] }}>
      {children}
    </I18n.Provider>
  );
}

export const useI18n = () => useContext(I18n);
