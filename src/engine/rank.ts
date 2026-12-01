import type { Prediction } from "./predict.ts";

/**
 * Was eine Empfehlung pro Stück wert ist, in Kupfer und gewichtet mit der Sicherheit.
 * Handelssignale: der Gewinn pro Stück (Kaufen: nach Wiederverkauf, Verkaufen: mehr als
 * normal). Prognosen: beim Kaufen der erwartete Gewinn, beim Verkaufen der vermiedene
 * Verlust. So landet ein Schwarzer Lotus mit -30 % vor einer Kiste für 97 Kupfer mit -70 %.
 */
export function worth(p: Prediction): number {
  if (p.market) return Math.max(0, p.market.profit ?? 0) * p.confidence;
  const rel = p.action === "buy" ? p.netUpside : Math.abs(p.impact);
  return (p.currentPrice ?? 1) * Math.max(0, rel) * p.confidence;
}

export const byWorth = (a: Prediction, b: Prediction) => worth(b) - worth(a);
