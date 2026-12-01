import { categorize, dropped, inFocus } from "../categories.ts";
import type { Config } from "../config.ts";
import type { Alert, Repo } from "../db/repo.ts";
import type { Knowledge } from "../knowledge/types.ts";
import { aiPredictions, mergePredictions } from "./ai.ts";
import { DAY_MS } from "./curve.ts";
import {
  MARKET_DEFAULTS,
  marketState,
  profitPerUnit,
  salePrice,
  thresholds,
  TRADE_DEFAULTS,
  tradeAction,
  usable,
  type Forecast,
  type MarketState,
  type Thresholds,
  type TradeAction,
  type TradeOptions,
  type Vendor,
} from "./market.ts";
import { byActionThenUpside, isoDate, predict, round, type Action, type MarketInfo, type Prediction } from "./predict.ts";
import { worth } from "./rank.ts";

/** Nur bei diesen Wechseln geht ein Alert raus: jetzt kaufen, jetzt verkaufen */
const ALERT_ACTIONS = new Set<Action>(["buy", "sell"]);
/** Kaufen, Verkaufen, Investieren: alles, was gerade zu tun ist */
const SIGNAL_ACTIONS = new Set<Action>(["buy", "sell", "invest"]);

export interface EngineDeps {
  repo: Repo;
  knowledge: Knowledge;
  config: Config;
}

/**
 * Setzt Kategorie und Verwendung bei der Handwerks-Fraktion und wirft BoE-Ausrüstung
 * raus, die keine Verfügung verlangt (ein ganz anderer Markt, dafür taugt das hier nicht).
 */
export function categorized(repo: Repo, list: Prediction[]): Prediction[] {
  const facts = repo.itemFacts(list.map((p) => p.itemId));
  const needs = repo.factionNeeds();
  const out: Prediction[] = [];
  for (const p of list) {
    const f = facts.get(p.itemId);
    const uses = needs.get(p.itemId);
    const category = categorize({ name: f?.name ?? p.itemName, classId: f?.classId ?? null, whKind: f?.whKind ?? null });
    if (dropped({ category, uses })) continue;
    out.push({ ...p, category, ...(uses ? { uses } : {}) });
  }
  return out;
}

/**
 * Alerts für Discord: Kategorie neu bestimmen (gerade frisch von Wowhead geholt) und nur
 * den Fokus behalten, also Handwerkswaren und Ausrüstung, die eine Verfügung verlangt.
 */
export function focusAlerts(repo: Repo, alerts: Alert[]): Alert[] {
  const fresh = new Map(categorized(repo, alerts.map((a) => a.prediction)).map((p) => [`${p.itemId}:${p.eventId}`, p]));
  return alerts.flatMap((a) => {
    const p = fresh.get(`${a.itemId}:${a.eventId}`);
    return p && inFocus(p) ? [{ ...a, prediction: p }] : [];
  });
}

export function predictionsFor(deps: EngineDeps, realm: string, now: number): Prediction[] {
  const opts = {
    realm,
    now,
    minUpside: deps.config.minUpside,
    minConfidence: deps.config.minConfidence,
    ahCut: deps.config.ahCut,
  };
  const prices = deps.repo.priceProvider(realm);
  const rules = predict(deps.knowledge, prices, opts);

  const assessments = deps.repo.assessments(realm, now - deps.config.aiMaxAgeDays * DAY_MS);
  if (assessments.length === 0) return categorized(deps.repo, rules);
  const names = deps.repo.itemNames(assessments.map((a) => a.itemId));
  for (const item of deps.knowledge.items) if (!names.has(item.id)) names.set(item.id, item.name);
  const ai = aiPredictions(assessments, prices, names, opts);
  return categorized(deps.repo, mergePredictions(rules, ai, new Set(assessments.map((a) => a.itemId))).sort(byActionThenUpside));
}

export function tradeOptions(config: Config): TradeOptions {
  return { ...TRADE_DEFAULTS, margin: config.tradeMargin, minProfit: config.tradeMinProfit, ahCut: config.ahCut, minConfidence: config.minConfidence };
}

/** Pro Item die maßgebliche Prognose: KI vor Handregel, sonst die stärkste */
function strongestForecasts(predictions: Prediction[]): Map<number, Prediction> {
  const rank = (p: Prediction) => (p.source === "ai" ? 1 : 0);
  const weight = (p: Prediction) => Math.abs(p.impact) * p.confidence;
  const out = new Map<number, Prediction>();
  for (const p of predictions) {
    const prev = out.get(p.itemId);
    if (!prev || rank(p) > rank(prev) || (rank(p) === rank(prev) && weight(p) > weight(prev))) out.set(p.itemId, p);
  }
  return out;
}

const HISTORY_MS = (MARKET_DEFAULTS.windowDays + 1) * DAY_MS;

/**
 * Handelssignale: pro Item im neuesten Scan, ob es sich JETZT lohnt zu kaufen (billig
 * gegenüber dem Normalpreis), zu verkaufen (teuer, oder die Prognose erwartet einen
 * Verfall) oder vor einem Event zu investieren. Dazu die Schwellen fürs Addon, das sie
 * mit seinem eigenen, frischen Scan vergleicht. BoE-Ausrüstung fällt raus wie überall.
 */
export function signalsFor(deps: EngineDeps, realm: string, now: number): Prediction[] {
  const latest = deps.repo.latestScanTs(realm);
  if (latest === null) return [];
  const opts = tradeOptions(deps.config);
  const today = isoDate(now);
  const forecasts = strongestForecasts(predictionsFor(deps, realm, now));
  const vendors = deps.repo.vendorPrices();
  const history = deps.repo.snapshotsSince(realm, latest - HISTORY_MS);
  const ids = [...history.keys()];
  const names = deps.repo.itemNames(ids);
  const facts = deps.repo.itemFacts(ids);
  const out: Prediction[] = [];
  for (const [itemId, snaps] of history) {
    if (snaps.at(-1)!.ts !== latest) continue; // im neuesten Scan nicht im AH
    const state = marketState(snaps);
    if (!state) continue;
    const f = forecasts.get(itemId) ?? null;
    const forecast = f ? usable({ change: f.impact, confidence: f.confidence, buyBy: f.buyUntil, sellFrom: f.sellFrom, sellBy: f.sellTo }, opts, today) : null;
    const name = names.get(itemId) ?? f?.itemName ?? `Item ${itemId}`;
    // Händler mit begrenztem Vorrat (Rezepte): deren Preis ist keine Obergrenze fürs AH
    const fact = facts.get(itemId);
    const recipe = categorize({ name, classId: fact?.classId ?? null, whKind: fact?.whKind ?? null }) === "recipe";
    const known = vendors.get(itemId);
    const vendor: Vendor = { sell: known?.sell ?? null, buy: recipe ? null : (known?.buy ?? null) };
    const t = thresholds(state, forecast, vendor, opts, today);
    if (!t) continue;
    out.push(toSignal(realm, itemId, name, state, t, tradeAction(state.now, t, state.thin), forecast ? f : null, vendor, opts));
  }
  return categorized(deps.repo, out).sort(bySignal);
}

const SIGNAL_ORDER: Record<Action, number> = { sell: 0, buy: 1, invest: 2, hold: 3, avoid: 4, watch: 5 };
/** Verkaufen, Kaufen, Investieren, Rest; darin nach Gewinn pro Stück */
export const bySignal = (a: Prediction, b: Prediction) => SIGNAL_ORDER[a.action] - SIGNAL_ORDER[b.action] || worth(b) - worth(a) || a.itemId - b.itemId;

function toSignal(
  realm: string,
  itemId: number,
  itemName: string,
  state: MarketState,
  t: Thresholds,
  action: TradeAction | null,
  f: Prediction | null,
  vendor: Vendor,
  opts: TradeOptions,
): Prediction {
  const keep = 1 - opts.ahCut;
  const spike = Math.max(t.normal * (1 + opts.margin), t.normal + opts.minSellGain / keep);
  const sale = salePrice(state.now, t.normal, state.thin);
  let reason: MarketInfo["reason"] = null;
  if (action === "buy") reason = "dip";
  else if (action === "invest") reason = "event";
  else if (action === "sell") reason = sale >= spike ? (state.thin ? "thin" : "spike") : t.target !== null && t.target > t.normal ? "peak" : "drop";
  const profit = action ? Math.round(profitPerUnit(action, state.now, t, opts.ahCut, state.thin)) : null;
  // Sicherheit: bei Signalen aus der Prognose deren Sicherheit, sonst wie viel Historie da ist
  const fromForecast = reason === "event" || reason === "drop" || reason === "peak";
  const confidence = fromForecast && f ? f.confidence : Math.min(1, state.days / 7);
  const exit = action === "invest" ? t.target : t.normal;
  return {
    source: "market",
    realm,
    itemId,
    itemName,
    eventId: "market",
    eventName: f?.eventName ?? "",
    eventDate: f?.eventDate ?? null,
    action: action ?? "watch",
    impact: round(state.now / t.normal - 1),
    confidence: round(confidence),
    netUpside: profit !== null && state.now > 0 ? round(profit / state.now) : 0,
    currentPrice: Math.round(state.now),
    baselinePrice: Math.round(t.normal),
    expectedPeakPrice: exit === null ? null : Math.round(exit),
    priceBasis: "history",
    buyUntil: f?.buyUntil ?? null,
    sellFrom: f?.sellFrom ?? null,
    sellTo: f?.sellTo ?? null,
    drivers: f?.drivers ?? [],
    market: {
      normal: Math.round(t.normal),
      days: state.days,
      trend: state.trend === null ? null : round(state.trend),
      buyBelow: t.buyBelow === null ? null : Math.floor(t.buyBelow),
      sellAbove: Math.ceil(t.sellAbove),
      investBelow: t.investBelow === null ? null : Math.floor(t.investBelow),
      noBuy: t.noBuy,
      target: t.target === null ? null : Math.round(t.target),
      vendorSell: vendor.sell,
      vendorBuy: vendor.buy,
      nowMin: state.nowMin,
      quantity: state.quantity,
      usualQty: Math.round(state.usualQty),
      thin: state.thin,
      scannedAt: state.scannedAt,
      profit,
      reason,
    },
    ...(f
      ? {
          forecast: {
            source: f.source === "ai" ? ("ai" as const) : ("rules" as const),
            change: f.impact,
            confidence: f.confidence,
            event: f.eventName,
            reason: f.drivers[0] ? (f.source === "ai" ? f.drivers[0].reason : `${f.drivers[0].chain}: ${f.drivers[0].reason}`) : null,
          },
        }
      : {}),
  };
}

/**
 * Ein Engine-Durchlauf: Handelssignale für alle aktiven Realms berechnen, loggen und
 * neue Alerts erzeugen, wenn ein Item auf "jetzt kaufen" oder "jetzt verkaufen" springt.
 */
export function runEngine(
  deps: EngineDeps,
  now = Date.now(),
): { predictions: number; alerts: Alert[]; /** Items mit Kauf-, Verkaufs- oder Investitionssignal, z. B. für Icons */ signalItemIds: number[] } {
  const realms = new Set(deps.repo.realms(now - 7 * DAY_MS));
  realms.add(deps.config.defaultRealm);

  const alerts: Alert[] = [];
  const signalIds = new Set<number>();
  let count = 0;
  deps.repo.transaction(() => {
    for (const realm of realms) {
      const signals = signalsFor(deps, realm, now);
      count += signals.length;
      const active = signals.filter((p) => SIGNAL_ACTIONS.has(p.action));
      // Einmal pro Scan loggen (Zeitpunkt = Scan), nicht bei jedem Durchlauf
      const scannedAt = signals[0]?.market?.scannedAt;
      if (scannedAt) deps.repo.logPredictions(scannedAt, active);
      for (const p of signals) {
        if (SIGNAL_ACTIONS.has(p.action)) signalIds.add(p.itemId);
        const previous = deps.repo.getAction(realm, p.itemId, p.eventId);
        if (previous === p.action) continue;
        if (previous === null && !SIGNAL_ACTIONS.has(p.action)) continue; // nichts zu merken
        deps.repo.setAction(realm, p.itemId, p.eventId, p.action, now);
        if (ALERT_ACTIONS.has(p.action)) alerts.push(deps.repo.insertAlert(now, p, previous));
      }
    }
  });
  return { predictions: count, alerts, signalItemIds: [...signalIds] };
}
