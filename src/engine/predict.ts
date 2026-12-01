import type { CategoryKey } from "../categories.ts";
import type { Knowledge } from "../knowledge/types.ts";
import type { NoBuy } from "./market.ts";
import { curveAt, curveFor, DAY_MS, eventStartMs, windowsFor } from "./curve.ts";
import { computeDemand } from "./demand.ts";

/**
 * Prognosen (Regeln, KI): buy/hold/sell/avoid/watch über Tage bis Wochen.
 * Handelssignale (market): buy = jetzt billig, sell = jetzt teuer, invest = vor einem
 * Event kaufen, watch = gerade nichts zu tun.
 */
export type Action = "buy" | "hold" | "sell" | "avoid" | "watch" | "invest";

export interface PriceStats {
  /** Median des Mindest-Buyouts in Kupfer */
  median: number;
  count: number;
}

export interface PriceProvider {
  stats(itemId: number, fromMs: number, toMs: number): PriceStats | null;
}

export interface PredictOptions {
  realm: string;
  now: number;
  /** Mindest-Gewinn nach AH-Gebühr für "kaufen", z. B. 0.15 */
  minUpside: number;
  minConfidence: number;
  /** AH-Gebühr beim Verkauf, Classic: 0.05 */
  ahCut: number;
}

/** Marktlage eines Handelssignals, Preise in Kupfer pro Stück */
export interface MarketInfo {
  /** Normalpreis der letzten Tage (jüngere zählen mehr), nach Händlergrenzen */
  normal: number;
  /** Tage mit Scans, auf denen der Normalpreis beruht */
  days: number;
  /** Letzte 3 Scan-Tage gegen die davor, -0.3 = um 30 % gefallen */
  trend: number | null;
  /** Kaufen bis: Wiederverkauf zum Normalpreis bringt genug Gewinn */
  buyBelow: number | null;
  /** Verkaufen ab */
  sellAbove: number;
  /** Investieren bis: Kauf jetzt bringt am Ziel der Prognose genug Gewinn */
  investBelow: number | null;
  /** Warum es kein Kaufen gibt: fällt seit Tagen, Prognose erwartet Verfall, zu billig */
  noBuy: NoBuy | null;
  /** Ziel der Prognose am heutigen Preisniveau */
  target: number | null;
  /** Händler zahlt so viel / verkauft es für so viel (nur Händlerware) */
  vendorSell: number | null;
  vendorBuy: number | null;
  nowMin: number;
  quantity: number;
  /** Übliche Menge im AH; deutlich weniger = dünnes Angebot */
  usualQty: number;
  thin: boolean;
  scannedAt: number;
  /** Gewinn pro Stück für die Aktion (Kaufen: nach Wiederverkauf, Verkaufen: mehr als normal) */
  profit: number | null;
  /**
   * Warum die Aktion: dip = billig, spike = teuer, thin = kaum Angebot (teurer einstellen),
   * drop = Prognose erwartet Verfall, peak = Event läuft, event = vor dem Event investieren
   */
  reason: "dip" | "spike" | "thin" | "drop" | "peak" | "event" | null;
}

/** Die Prognose hinter einem Handelssignal */
export interface ForecastInfo {
  source: "rules" | "ai";
  /** Erwartete Änderung, -0.3 = 30 % Verfall */
  change: number;
  confidence: number;
  event: string;
  reason: string | null;
}

export interface Prediction {
  /** rules = Handregeln aus knowledge/, ai = KI-Analyse, market = Handelssignal aus Preisen und Prognose */
  source: "rules" | "ai" | "market";
  realm: string;
  itemId: number;
  itemName: string;
  /** Bei KI-Prognosen "ai" */
  eventId: string;
  /** Bei KI-Prognosen der Treiber, z. B. "Onyxia 9.12. → Feuerschutz" */
  eventName: string;
  eventDate: string | null;
  action: Action;
  /** Erwarteter Aufschlag zum Peak gegenüber dem Normalpreis, negativ = erwarteter Preisverfall */
  impact: number;
  confidence: number;
  /** Erwarteter Gewinn, wenn man jetzt kauft und am Peak verkauft (nach AH-Gebühr) */
  netUpside: number;
  currentPrice: number | null;
  baselinePrice: number | null;
  expectedPeakPrice: number | null;
  /** history = Normalpreis aus Scans vor dem Run-up, current = aus aktuellem Preis zurückgerechnet */
  priceBasis: "history" | "current" | "none";
  buyUntil: string | null;
  sellFrom: string | null;
  sellTo: string | null;
  drivers: Array<{ chain: string; reason: string; impact: number; confidence: number }>;
  /** Kategorie (siehe categories.ts), gesetzt von predictionsFor */
  category?: CategoryKey;
  /** Welche Verfügungen und Kisten der Handwerks-Fraktion das Item verlangen */
  uses?: string[];
  /** Nur bei Handelssignalen */
  market?: MarketInfo;
  forecast?: ForecastInfo;
}

const CURRENT_WINDOW_MS = 2 * DAY_MS;
const BASELINE_WINDOW_MS = 7 * DAY_MS;
const MIN_BASELINE_SAMPLES = 3;
const MAX_DRIVERS = 3;

const ACTION_ORDER: Record<Action, number> = { sell: 0, buy: 1, invest: 2, hold: 3, avoid: 4, watch: 5 };

export const byActionThenUpside = (a: Prediction, b: Prediction): number =>
  ACTION_ORDER[a.action] - ACTION_ORDER[b.action] || b.netUpside - a.netUpside;

export const round = (x: number, digits = 3): number => Number(x.toFixed(digits));
export const isoDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

export function predict(k: Knowledge, prices: PriceProvider, opts: PredictOptions): Prediction[] {
  const names = new Map(k.items.map((i) => [i.id, i.name]));
  const nameOf = (id: number) => names.get(id) ?? `Item ${id}`;
  const out: Prediction[] = [];

  for (const event of k.events) {
    const curve = curveFor(event);
    const w = windowsFor(event, curve);
    if (opts.now >= w.expires) continue;

    const c = curveAt((opts.now - eventStartMs(event)) / DAY_MS, curve);

    for (const d of computeDemand(k, event.id).values()) {
      const current = prices.stats(d.itemId, opts.now - CURRENT_WINDOW_MS, opts.now)?.median ?? null;

      // Normalpreis: am liebsten aus Scans vor dem Run-up. Sonst aus dem
      // aktuellen Preis zurückrechnen, abzüglich des Anteils, den die Kurve
      // schon erwartet.
      const anchor = Math.min(opts.now, w.runUpStart);
      const history = prices.stats(d.itemId, anchor - BASELINE_WINDOW_MS, anchor);
      let baseline: number | null = null;
      let priceBasis: Prediction["priceBasis"] = "none";
      if (history && history.count >= MIN_BASELINE_SAMPLES) {
        baseline = history.median;
        priceBasis = "history";
      } else if (current !== null) {
        baseline = current / (1 + d.impact * c);
        priceBasis = "current";
      }

      const expectedPeak = baseline === null ? null : baseline * (1 + d.impact);
      const netUpside =
        expectedPeak !== null && current !== null
          ? (expectedPeak * (1 - opts.ahCut)) / current - 1
          : ((1 + d.impact) / (1 + d.impact * c)) * (1 - opts.ahCut) - 1;

      let action: Action;
      if (opts.now >= w.sellTo) action = "avoid";
      else if (opts.now >= w.sellFrom) action = "sell";
      else if (opts.now >= w.buyUntil) action = "hold";
      else action = netUpside >= opts.minUpside && d.confidence >= opts.minConfidence ? "buy" : "watch";

      out.push({
        source: "rules",
        realm: opts.realm,
        itemId: d.itemId,
        itemName: nameOf(d.itemId),
        eventId: event.id,
        eventName: event.name,
        eventDate: event.date,
        action,
        impact: round(d.impact),
        confidence: round(d.confidence),
        netUpside: round(netUpside),
        currentPrice: current === null ? null : Math.round(current),
        baselinePrice: baseline === null ? null : Math.round(baseline),
        expectedPeakPrice: expectedPeak === null ? null : Math.round(expectedPeak),
        priceBasis,
        buyUntil: isoDate(w.buyUntil),
        sellFrom: isoDate(w.sellFrom),
        sellTo: isoDate(w.sellTo),
        drivers: d.drivers.slice(0, MAX_DRIVERS).map((dr) => ({
          chain: [event.name, ...dr.path.map(nameOf)].join(" → "),
          reason: dr.reason,
          impact: round(dr.impact),
          confidence: round(dr.confidence),
        })),
      });
    }
  }

  return out.sort(byActionThenUpside);
}
