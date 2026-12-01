import { DAY_MS } from "./curve.ts";

/**
 * Echtzeit-Handel: Was lohnt sich JETZT zu kaufen oder zu verkaufen?
 *
 * Grundlage ist der Normalpreis: der gewichtete Median der Tageswerte vor dem neuesten
 * Scan, jüngere Tage zählen mehr. Daraus drei Schwellen in Kupfer pro Stück:
 *
 *  - Kaufen bis: so billig, dass der Wiederverkauf zum Normalpreis nach AH-Gebühr
 *    mindestens `margin` und `minProfit` bringt. Nicht, wenn der Preis seit Tagen fällt
 *    oder die Prognose einen Verfall erwartet (fallendes Messer).
 *  - Verkaufen ab: deutlich über dem Normalpreis. Erwartet die Prognose einen Verfall,
 *    reicht es, wenn der vom heutigen Preis aus noch kommt. Erwartet sie einen Anstieg,
 *    erst ab ihrem Ziel.
 *  - Investieren bis: Die Prognose erwartet einen Anstieg (z. B. vor einem Raid), und
 *    ein Kauf jetzt bringt am Ziel `margin` und `minProfit`.
 *
 * Händlerpreise begrenzen: Unter dem Händler-Ankaufspreis verkauft im AH niemand sinnvoll,
 * und keine Prognose steigt über das, wofür ein Händler das Item verkauft (sofern sich der
 * Markt an diesen Preis hält).
 *
 * Die Schwellen gehen ans Addon. Das vergleicht sie mit seinem eigenen, frischen Scan,
 * so stimmen die Listen im Spiel sofort nach dem Scannen.
 */

/** Ein Scan-Wert eines Items, Preise in Kupfer pro Stück */
export interface Snapshot {
  ts: number;
  /** Ø der günstigsten 15 % */
  price: number;
  min: number;
  quantity: number;
}

export interface MarketState {
  /** Preis im neuesten Scan (Ø der günstigsten 15 %) */
  now: number;
  nowMin: number;
  quantity: number;
  scannedAt: number;
  /** Normalpreis, null bei zu wenig Historie */
  normal: number | null;
  /** Tage mit genug Angebot, auf denen der Normalpreis beruht */
  days: number;
  /** Letzte 3 Scan-Tage gegen die davor: -0.3 = um 30 % gefallen */
  trend: number | null;
  /** Übliche Menge im AH (Median der Scans davor) */
  usualQty: number;
  /** Gerade kaum Angebot: Der Preis kommt von wenigen Auktionen und ist wenig verlässlich */
  thin: boolean;
}

export interface MarketOptions {
  /** So weit schaut der Normalpreis zurück */
  windowDays: number;
  /** Nach so vielen Tagen zählt ein Tageswert nur noch halb */
  halfLifeDays: number;
  /** Mindestens so viele Tage mit genug Angebot, sonst kein Normalpreis */
  minDays: number;
}

export const MARKET_DEFAULTS: MarketOptions = { windowDays: 14, halfLifeDays: 3, minDays: 3 };

/** Scans so kurz vor dem neuesten gehören auch zu "jetzt", nicht zum Normalpreis */
const NOW_CLUSTER_MS = 2 * 3_600_000;
const TREND_DAYS = 3;
/** Unter einem Viertel der üblichen Menge gilt das Angebot als dünn */
export const THIN = 0.25;
/**
 * Verkaufssignale rechnen höchstens mit so viel über normal: Liegen nur noch Auktionen zu
 * Mondpreisen drin (jemand hat den Markt leer gekauft), verkauft man realistisch darunter.
 * Bei dünnem Angebot noch vorsichtiger.
 */
export const SALE_CAP = 2;
export const THIN_SALE_CAP = 1.5;

export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Kein einzelner Tag darf mehr als 40 % ausmachen, auch wenn davor tagelang nicht gescannt wurde */
const MAX_DAY_SHARE = 0.4;

function weightedMedian(points: Array<{ value: number; weight: number }>): number {
  const total = points.reduce((sum, p) => sum + p.weight, 0);
  const top = points.reduce((a, b) => (b.weight > a.weight ? b : a), points[0]!);
  const others = total - top.weight;
  if (others > 0 && top.weight > MAX_DAY_SHARE * total) {
    points = points.map((p) => (p === top ? { ...p, weight: (MAX_DAY_SHARE / (1 - MAX_DAY_SHARE)) * others } : p));
  }
  const sorted = [...points].sort((a, b) => a.value - b.value);
  const half = sorted.reduce((sum, p) => sum + p.weight, 0) / 2;
  let acc = 0;
  for (const p of sorted) {
    acc += p.weight;
    if (acc >= half) return p.value;
  }
  return sorted.at(-1)!.value;
}

/**
 * history: alle Scans eines Items, nach Zeit aufsteigend. Tageswerte sind der Median der
 * Scans eines Tages. Jüngere Tage zählen mehr, Tage mit kaum Angebot fast gar nicht:
 * Zwei Auktionen zu Mondpreisen sagen nichts über den Normalpreis.
 */
export function marketState(history: Snapshot[], opts: MarketOptions = MARKET_DEFAULTS): MarketState | null {
  const latest = history.at(-1);
  if (!latest) return null;
  const from = latest.ts - opts.windowDays * DAY_MS;
  const past = history.filter((s) => s.ts >= from && s.ts <= latest.ts - NOW_CLUSTER_MS);
  const usualQty = past.length > 0 ? median(past.map((s) => s.quantity)) : latest.quantity;
  const liquidity = (qty: number) => (usualQty > 0 ? Math.min(1, qty / usualQty) : 1);
  const byDay = new Map<number, Snapshot[]>();
  for (const s of past) {
    const day = Math.floor(s.ts / DAY_MS);
    const list = byDay.get(day);
    if (list) list.push(s);
    else byDay.set(day, [s]);
  }
  const days = [...byDay]
    .map(([day, scans]) => ({ day, price: median(scans.map((s) => s.price)), liq: liquidity(Math.max(...scans.map((s) => s.quantity))) }))
    .sort((a, b) => a.day - b.day);
  const solid = days.filter((d) => d.liq >= THIN);
  const state: MarketState = {
    now: latest.price,
    nowMin: latest.min,
    quantity: latest.quantity,
    scannedAt: latest.ts,
    normal: null,
    days: solid.length,
    trend: null,
    usualQty,
    thin: liquidity(latest.quantity) < THIN,
  };
  if (solid.length < opts.minDays) return state;
  const today = latest.ts / DAY_MS;
  state.normal = weightedMedian(days.map((d) => ({ value: d.price, weight: 0.5 ** ((today - (d.day + 0.5)) / opts.halfLifeDays) * d.liq })));
  const recent = solid.slice(-TREND_DAYS);
  const older = solid.slice(0, -TREND_DAYS);
  if (older.length > 0) state.trend = median(recent.map((d) => d.price)) / median(older.map((d) => d.price)) - 1;
  return state;
}

/** Händlerpreise in Kupfer: was der Händler zahlt, und wofür er es verkauft (nur Händlerware) */
export interface Vendor {
  sell: number | null;
  buy: number | null;
}

/** Prognose (KI oder Handregel) als relative Änderung zum heutigen Preisniveau */
export interface Forecast {
  /** -0.3 = erwartet 30 % Verfall */
  change: number;
  confidence: number;
  buyBy: string | null;
  sellFrom: string | null;
  sellBy: string | null;
}

export interface TradeOptions {
  /** Mindest-Gewinn nach AH-Gebühr beim Kaufen und Investieren, z. B. 0.2 */
  margin: number;
  /** Mindest-Gewinn pro Stück in Kupfer beim Kaufen und Investieren */
  minProfit: number;
  /** Verkaufen erst, wenn es pro Stück so viel mehr bringt als der Normalpreis */
  minSellGain: number;
  /** AH-Gebühr beim Verkauf, Classic: 0.05 */
  ahCut: number;
  minConfidence: number;
  /** Trend ab dem ein Item als fallend gilt: dann kein Kaufsignal */
  falling: number;
}

export const TRADE_DEFAULTS: TradeOptions = {
  margin: 0.2,
  minProfit: 500,
  minSellGain: 100,
  ahCut: 0.05,
  minConfidence: 0.25,
  falling: -0.15,
};

export type TradeAction = "buy" | "sell" | "invest";

/** Warum es gerade kein Kaufen gibt */
export type NoBuy = "falling" | "forecast" | "cheap";

export interface Thresholds {
  /** Normalpreis nach Händlergrenzen */
  normal: number;
  /** Ziel der Prognose am heutigen Preisniveau, nach Händlergrenzen */
  target: number | null;
  buyBelow: number | null;
  sellAbove: number;
  investBelow: number | null;
  noBuy: NoBuy | null;
}

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
/** Liegt der Normalpreis höchstens so weit über dem Händler-Verkaufspreis, gilt der als Deckel */
const VENDOR_RESPECTED = 1.2;

/** Nur Prognosen, die sicher genug und noch nicht abgelaufen sind */
export function usable(f: Forecast | null, opts: TradeOptions, today: string): Forecast | null {
  if (!f || f.change === 0 || f.confidence < opts.minConfidence) return null;
  if (f.sellBy && today > f.sellBy) return null;
  return f;
}

export function thresholds(
  state: MarketState,
  forecast: Forecast | null,
  vendor: Vendor,
  opts: TradeOptions,
  today: string,
): Thresholds | null {
  if (state.normal === null) return null;
  const keep = 1 - opts.ahCut;
  // Unter dem Händler-Ankauf hält sich kein AH-Preis: den zahlt jeder Händler für jedes Item.
  const floor = vendor.sell ?? 0;
  const normal = Math.max(state.normal, floor);
  // Was ein Händler verkauft, steigt im AH nicht darüber. Aber nur, wenn sich der Markt
  // daran hält: Sonst ist der Händler begrenzt, will Ruf oder eine Sonderwährung.
  const ceiling = vendor.buy !== null && normal <= vendor.buy * VENDOR_RESPECTED ? Math.max(normal, vendor.buy) : Infinity;
  const fc = usable(forecast, opts, today);
  const target = fc ? clamp(normal * (1 + fc.change), floor, ceiling) : null;
  const up = fc !== null && target !== null && target > normal;
  const down = fc !== null && target !== null && target < normal;

  // Kaufen: Wiederverkauf zum Normalpreis bringt margin und minProfit
  let buyBelow: number | null = null;
  let noBuy: NoBuy | null = null;
  if (state.trend !== null && state.trend <= opts.falling) noBuy = "falling";
  else if (down) noBuy = "forecast";
  else {
    const b = Math.min((normal * keep) / (1 + opts.margin), normal * keep - opts.minProfit);
    if (b > 0) buyBelow = b;
    else noBuy = "cheap";
  }

  // Verkaufen: deutlich über normal, und es muss sich pro Stück lohnen
  let sellAbove = Math.max(normal * (1 + opts.margin), normal + opts.minSellGain / keep);
  if (up && target !== null) {
    const inWindow = fc!.sellFrom !== null && today >= fc!.sellFrom;
    // Vor dem Event halten bis zum Ziel, im Verkaufsfenster reicht ein Großteil davon
    sellAbove = inWindow ? Math.min(sellAbove, Math.max(normal, target * (1 - opts.margin))) : Math.max(sellAbove, target);
  }
  if (down && target !== null) {
    // Der erwartete Verfall muss vom heutigen Preis aus noch kommen
    sellAbove = Math.min(sellAbove, Math.max(target / (1 - opts.margin), target + opts.minSellGain / keep));
  }
  // Bringt das AH nach Gebühr weniger als der Händler, ist das kein Verkaufssignal fürs AH
  sellAbove = Math.max(sellAbove, floor / keep);

  // Investieren: vor dem Event kaufen, am Ziel verkaufen
  let investBelow: number | null = null;
  if (up && target !== null && !(fc!.buyBy && today > fc!.buyBy) && !(fc!.sellFrom && today >= fc!.sellFrom)) {
    const i = Math.min((target * keep) / (1 + opts.margin), target * keep - opts.minProfit);
    if (i > 0) investBelow = i;
  }

  return { normal, target, buyBelow, sellAbove, investBelow, noBuy };
}

/**
 * Was jetzt zu tun ist, gemessen am aktuellen Preis. Verkaufen zählt mit dem realistischen
 * Verkaufspreis (siehe salePrice), Kaufen mit dem, was man jetzt zahlt. Das Addon rechnet genauso.
 */
export function tradeAction(now: number, t: Thresholds, thin = false): TradeAction | null {
  if (salePrice(now, t.normal, thin) >= t.sellAbove) return "sell";
  if (t.buyBelow !== null && now <= t.buyBelow) return "buy";
  if (t.investBelow !== null && now <= t.investBelow) return "invest";
  return null;
}

/**
 * Wofür man jetzt realistisch verkauft: der aktuelle Preis, aber höchstens das Doppelte
 * vom Normalpreis, bei dünnem Angebot das 1,5-Fache.
 */
export function salePrice(now: number, normal: number, thin: boolean): number {
  return Math.min(now, normal * (thin ? THIN_SALE_CAP : SALE_CAP));
}

/**
 * Gewinn pro Stück in Kupfer: beim Kaufen nach Wiederverkauf zum Normalpreis, beim
 * Investieren am Ziel, beim Verkaufen das, was man gegenüber dem Normalpreis mehr bekommt.
 */
export function profitPerUnit(action: TradeAction, now: number, t: Thresholds, ahCut: number, thin = false): number {
  const keep = 1 - ahCut;
  if (action === "buy") return t.normal * keep - now;
  if (action === "invest") return (t.target ?? t.normal) * keep - now;
  return (salePrice(now, t.normal, thin) - t.normal) * keep;
}
