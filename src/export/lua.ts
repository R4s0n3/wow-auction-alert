import type { Prediction } from "../engine/predict.ts";

function luaString(s: string): string {
  const escaped = s
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/[\x00-\x1f]/g, (ch) => `\\${ch.charCodeAt(0)}`);
  return `"${escaped}"`;
}

function luaField(key: string, value: string | number | boolean | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value ? `${key} = true` : null;
  return `${key} = ${typeof value === "number" ? String(value) : luaString(value)}`;
}

const fields = (list: Array<string | null>) => list.filter((f): f is string => f !== null).join(", ");

export interface AddonMeta {
  realm: string;
  /** ms */
  generatedAt: number;
  /** Mindest-Gewinn nach AH-Gebühr und pro Stück, damit das Addon genauso rechnet */
  margin: number;
  minProfit: number;
  ahCut: number;
}

/**
 * Erzeugt die Data.lua fürs Addon (Version 2: ein Eintrag pro Item mit Schwellen). Das
 * Addon vergleicht die Schwellen mit seinem eigenen, frischen Scan und weiß so sofort
 * nach dem Scannen, was sich jetzt zu kaufen oder zu verkaufen lohnt. Preise in Kupfer.
 */
export function toAddonLua(signals: Prediction[], meta: AddonMeta): string {
  const scannedAt = Math.max(0, ...signals.map((p) => p.market?.scannedAt ?? 0));
  const lines = [
    "-- Automatisch generiert vom wow-ah-prediction Server. Nicht von Hand bearbeiten.",
    "WAHP_DATA = {",
    "  version = 2,",
    `  realm = ${luaString(meta.realm)},`,
    `  generatedAt = ${Math.floor(meta.generatedAt / 1000)},`,
    `  scannedAt = ${Math.floor(scannedAt / 1000)},`,
    `  margin = ${meta.margin}, minProfit = ${meta.minProfit}, ahCut = ${meta.ahCut},`,
    "  items = {",
  ];
  for (const p of signals) {
    const m = p.market;
    if (!m) continue;
    const ai = p.forecast
      ? `ai = { ${fields([
          luaField("change", p.forecast.change),
          luaField("conf", p.forecast.confidence),
          luaField("event", p.forecast.event || null),
          luaField("why", p.forecast.reason),
          luaField("src", p.forecast.source),
          luaField("buyBy", p.buyUntil),
          luaField("sellFrom", p.sellFrom),
          luaField("sellTo", p.sellTo),
        ])} }`
      : null;
    const entry = fields([
      luaField("name", p.itemName),
      luaField("cat", p.category ?? null),
      luaField("uses", p.uses?.length ? p.uses.slice(0, 3).join(" · ") : null),
      luaField("action", p.action === "watch" ? null : p.action),
      luaField("reason", m.reason),
      luaField("now", p.currentPrice),
      luaField("normal", m.normal),
      luaField("buy", m.buyBelow),
      luaField("sell", m.sellAbove),
      luaField("invest", m.investBelow),
      luaField("target", m.target),
      luaField("profit", m.profit),
      luaField("conf", p.confidence),
      luaField("days", m.days),
      luaField("trend", m.trend),
      luaField("qty", m.quantity),
      luaField("usualQty", m.usualQty),
      luaField("thin", m.thin),
      luaField("noBuy", m.noBuy),
      luaField("vendor", m.vendorSell),
      ai,
    ]);
    lines.push(`    [${p.itemId}] = { ${entry} },`);
  }
  lines.push("  },", "}", "");
  return lines.join("\n");
}
