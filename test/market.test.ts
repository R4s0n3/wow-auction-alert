import { describe, expect, test } from "bun:test";
import { marketState, profitPerUnit, salePrice, thresholds, TRADE_DEFAULTS, tradeAction, type Forecast, type Snapshot } from "../src/engine/market.ts";
import { DAY } from "./fixtures.ts";

const T0 = Date.parse("2026-12-01T00:40:00Z");
const NONE = { sell: null, buy: null };
const TODAY = "2026-12-01";

/** Ein Scan pro Tag, der letzte Wert ist "jetzt". [Preis, Menge] */
function history(points: Array<[number, number]>): Snapshot[] {
  return points.map(([price, quantity], i) => ({ ts: T0 - (points.length - 1 - i) * DAY, price, min: price, quantity }));
}

const fc = (change: number, over: Partial<Forecast> = {}): Forecast => ({ change, confidence: 0.6, buyBy: null, sellFrom: null, sellBy: null, ...over });

/** Vier Tage 10s, dann `now` */
const steady = (now: number, qty = 50) => marketState(history([[1000, 50], [1000, 50], [1000, 50], [1000, 50], [now, qty]]))!;

describe("Normalpreis", () => {
  test("gewichteter Median der Tage davor; zu wenig Historie: keiner", () => {
    const s = marketState(history([[100, 50], [110, 50], [105, 50], [80, 50]]))!;
    expect(s).toMatchObject({ now: 80, normal: 105, days: 3, usualQty: 50, thin: false });
    expect(marketState(history([[100, 50], [80, 50]]))!.normal).toBeNull();
    expect(marketState([])).toBeNull();
  });

  test("Tage mit kaum Angebot zählen fast nicht: zwei Westen zu 1g 20s machen keinen Normalpreis", () => {
    // Schwarze Magierweste: sonst ~52s bei hunderten im AH, gestern nur 2 Stück zu 1g 20s
    const s = marketState(history([[5300, 46], [5000, 219], [5200, 83], [4900, 91], [5500, 260], [12000, 2], [5200, 481]]))!;
    expect(s.normal).toBe(5200);
    expect(s.days).toBe(5); // der dünne Tag zählt nicht als Tag
  });

  test("ein einzelner Tag macht keinen Normalpreis, auch nach Tagen ohne Scan (Thoriumröhre)", () => {
    // 21.–26.11. um 1g, dann vier Tage kein Scan, am 30.11. ein Tag zu 1g 59s, jetzt 85s
    const snaps: Snapshot[] = [
      [21, 10900, 54], [23, 9400, 121], [23.5, 8900, 172], [24, 11000, 51], [25, 11400, 519], [26, 8000, 92], [30.6, 15900, 536],
    ].map(([d, price, quantity]) => ({ ts: Date.parse("2026-11-01T00:00:00Z") + (d! - 1) * DAY, price: price!, min: price!, quantity: quantity! }));
    snaps.push({ ts: T0, price: 8550, min: 8000, quantity: 333 });
    expect(marketState(snaps)!.normal).toBe(11400);
  });

  test("Trend: die letzten 3 Tage gegen die davor", () => {
    const s = marketState(history([[600, 50], [290, 50], [200, 50], [175, 50], [106, 50], [90, 50], [68, 50]]))!;
    expect(s.trend).toBeCloseTo(106 / 290 - 1, 3);
  });

  test("Scans kurz vor dem neuesten gehören zu jetzt, nicht zum Normalpreis", () => {
    const snaps = history([[100, 50], [100, 50], [100, 50], [100, 50]]);
    snaps.push({ ts: T0 - 30 * 60_000, price: 400, min: 400, quantity: 50 }, { ts: T0 + 10 * 60_000, price: 300, min: 300, quantity: 50 });
    expect(marketState(snaps)).toMatchObject({ now: 300, normal: 100 });
  });
});

describe("Schwellen und Aktion", () => {
  test("billig: kaufen, wenn der Wiederverkauf 20 % und 5s bringt", () => {
    const t = thresholds(steady(700), null, NONE, TRADE_DEFAULTS, TODAY)!;
    // 10s × 0,95 / 1,2 = 7s 91c, aber 10s × 0,95 - 5s = 4s 50c
    expect(t.buyBelow).toBe(450);
    expect(tradeAction(700, t)).toBeNull();
    expect(tradeAction(450, t)).toBe("buy");
    expect(profitPerUnit("buy", 450, t, 0.05)).toBe(500);
  });

  test("teuer: verkaufen ab 20 % über normal", () => {
    const t = thresholds(steady(1300), null, NONE, TRADE_DEFAULTS, TODAY)!;
    expect(t.sellAbove).toBe(1200);
    expect(tradeAction(1300, t)).toBe("sell");
    expect(profitPerUnit("sell", 1300, t, 0.05)).toBeCloseTo(285, 6);
  });

  test("fällt seit Tagen: kein Kaufen, auch wenn es billig aussieht (Silithidpanzer)", () => {
    const s = marketState(history([[61000, 14], [29000, 50], [20000, 24], [17500, 38], [10600, 57], [9000, 120], [6800, 185]]))!;
    const t = thresholds(s, null, NONE, TRADE_DEFAULTS, TODAY)!;
    expect(t.noBuy).toBe("falling");
    expect(t.buyBelow).toBeNull();
  });

  test("Prognose erwartet Verfall: verkaufen nur, wenn er vom heutigen Preis aus noch kommt", () => {
    const t = thresholds(steady(1000), fc(-0.3), NONE, TRADE_DEFAULTS, TODAY)!;
    expect(t.noBuy).toBe("forecast");
    expect(t.target).toBe(700);
    expect(t.sellAbove).toBe(875); // 7s / 0,8
    expect(tradeAction(1000, t)).toBe("sell");
    expect(tradeAction(800, t)).toBeNull(); // der Verfall ist schon da
  });

  test("Prognose erwartet Anstieg: vor dem Event investieren, verkaufen erst am Ziel", () => {
    const t = thresholds(steady(1000), fc(0.5, { buyBy: "2026-12-05", sellFrom: "2026-12-09" }), NONE, TRADE_DEFAULTS, TODAY)!;
    expect(t.target).toBe(1500);
    expect(t.sellAbove).toBe(1500);
    expect(t.investBelow).toBe(925); // 15s × 0,95 - 5s Mindestgewinn (weniger als 15s × 0,95 / 1,2)
    expect(tradeAction(1000, t)).toBeNull(); // am Ziel nur 4s 25c Gewinn
    expect(tradeAction(900, t)).toBe("invest");
    expect(tradeAction(1300, t)).toBeNull();
    // Im Verkaufsfenster reicht ein Großteil vom Ziel
    const during = thresholds(steady(1000), fc(0.5, { sellFrom: "2026-11-30" }), NONE, TRADE_DEFAULTS, TODAY)!;
    expect(during.investBelow).toBeNull();
    expect(during.sellAbove).toBe(1200);
    // Abgelaufene oder unsichere Prognosen zählen nicht
    expect(thresholds(steady(1000), fc(0.5, { sellBy: "2026-11-30" }), NONE, TRADE_DEFAULTS, TODAY)!.target).toBeNull();
    expect(thresholds(steady(1000), fc(0.5, { confidence: 0.1 }), NONE, TRADE_DEFAULTS, TODAY)!.target).toBeNull();
  });
});

describe("Händlerpreise", () => {
  test("Untergrenze: liegt der Preis am Händler-Ankauf, gibt es nichts zu holen (Silberner Dietrich)", () => {
    const s = marketState(history([[50, 196], [50, 212], [52, 523], [51, 178], [51, 153]]))!;
    const t = thresholds(s, fc(0.3), { sell: 50, buy: null }, TRADE_DEFAULTS, TODAY)!;
    expect(t.noBuy).toBe("cheap");
    expect(t.investBelow).toBeNull();
    expect(tradeAction(51, t)).toBeNull();
  });

  test("AH-Verkauf erst, wenn er nach Gebühr mehr bringt als der Händler", () => {
    const t = thresholds(steady(1000), null, { sell: 2000, buy: null }, TRADE_DEFAULTS, TODAY)!;
    expect(t.normal).toBe(2000);
    expect(t.sellAbove).toBeGreaterThanOrEqual(2000 / 0.95);
  });

  test("Deckel nur, wenn sich der Markt daran hält: kein Händler-Lotus für 40s", () => {
    // Händlerware für 5s, AH-Normalpreis 5s 50c: Prognose +100 % wird auf 5s 50c gedeckelt
    const s = marketState(history([[550, 50], [550, 50], [550, 50], [550, 50], [550, 50]]))!;
    expect(thresholds(s, fc(1), { sell: 125, buy: 500 }, TRADE_DEFAULTS, TODAY)!.target).toBe(550);
    // Schwarzer Lotus "beim Händler für 40s", im AH 8g 80s: Händlerpreis ignorieren
    const lotus = marketState(history([[88000, 50], [88000, 50], [88000, 50], [88000, 50], [130000, 40]]))!;
    const t = thresholds(lotus, null, { sell: 1000, buy: 4000 }, TRADE_DEFAULTS, TODAY)!;
    expect(t.normal).toBe(88000);
    expect(tradeAction(130000, t)).toBe("sell");
  });
});

describe("Mondpreise und dünnes Angebot", () => {
  test("Verkaufen rechnet höchstens mit dem Doppelten, bei kaum Angebot mit dem 1,5-Fachen", () => {
    expect(salePrice(10_000, 1_000, false)).toBe(2_000);
    expect(salePrice(10_000, 1_000, true)).toBe(1_500);
    expect(salePrice(1_100, 1_000, true)).toBe(1_100);
    // Skorpidstachel: sonst 300 im AH für 1s, jetzt 29 Stück zu je 1g
    const s = marketState(history([[100, 300], [100, 280], [100, 320], [100, 300], [10_000, 29]]))!;
    expect(s.thin).toBe(true);
    const t = thresholds(s, null, NONE, { ...TRADE_DEFAULTS, minSellGain: 10 }, TODAY)!;
    expect(tradeAction(s.now, t, s.thin)).toBe("sell");
    expect(profitPerUnit("sell", s.now, t, 0.05, s.thin)).toBeCloseTo(47.5, 6); // (1,5 × 1s - 1s) × 0,95
  });

  test("ein Mondpreis macht kein Investieren, nur weil er gedeckelt wird", () => {
    const t = thresholds(marketState(history([[1000, 50], [1000, 50], [1000, 50], [1000, 50], [9000, 50]]))!, fc(2), NONE, TRADE_DEFAULTS, TODAY)!;
    expect(t.investBelow).toBeGreaterThan(2000); // Ziel 30s
    expect(tradeAction(9000, t)).not.toBe("invest");
  });
});
