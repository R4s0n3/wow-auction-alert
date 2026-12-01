import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { startServer, type AppContext } from "../src/api/server.ts";
import { loadConfig } from "../src/config.ts";
import { openDatabase } from "../src/db/database.ts";
import { Repo } from "../src/db/repo.ts";
import { predictionsFor, runEngine, signalsFor } from "../src/engine/run.ts";
import { toAddonLua } from "../src/export/lua.ts";
import { discordMessages, dots, itemLines, sendDiscord, shortGold, weeklyMessages } from "../src/live/discord.ts";
import { digestDue, sendWeeklyDigest } from "../src/digest.ts";
import type { Alert } from "../src/db/repo.ts";
import type { Prediction } from "../src/engine/predict.ts";
import { LiveHub } from "../src/live/hub.ts";
import { DAY, EVENT_MS, seedHistory, testKnowledge } from "./fixtures.ts";

const NOW = EVENT_MS - 25 * DAY;
const TOKEN = "test-token";

function makeContext(): AppContext {
  return {
    repo: new Repo(openDatabase(":memory:")),
    knowledge: testKnowledge,
    config: loadConfig({ INGEST_TOKEN: TOKEN, DEFAULT_REALM: "eu" }),
    hub: new LiveHub(),
    now: () => NOW,
    // Keine echten Anfragen an Wowhead aus den Tests
    iconFetch: (async () => new Response(null, { status: 404 })) as unknown as typeof fetch,
  };
}

let ctx = makeContext();
const server = startServer(
  new Proxy({} as AppContext, { get: (_, key) => ctx[key as keyof AppContext] }),
  0,
);
const url = (path: string) => new URL(path, server.url).toString();
const json = (res: Response): Promise<any> => res.json();

const postScan = (body: unknown, token = TOKEN) =>
  fetch(url("/scans"), {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });

const scan = (minBuyout: number, scannedAt = Math.floor(NOW / 1000) - 3600) => ({
  realm: "eu",
  source: "test",
  scannedAt,
  items: [{ itemId: 4, minBuyout, quantity: 20 }],
});

/** Neuester Scan eine Stunde vor "jetzt", davor ein Scan pro Tag */
const LAST = NOW - 3_600_000;

/** Pestblüte sonst 30s, jetzt 20s (billig: kaufen). Kupferbarren sonst 50s, jetzt 75s (teuer: verkaufen). */
function seedMarket(c: AppContext = ctx): void {
  seedHistory(c.repo, "eu", LAST, [
    { itemId: 4, prices: [3000, 3000, 3000, 3000, 2000] },
    { itemId: 77, prices: [5000, 5000, 5000, 5000, 7500], name: "Kupferbarren", classId: 7 },
  ]);
}

beforeEach(() => {
  ctx.hub.close();
  ctx = makeContext();
});

afterAll(() => {
  ctx.hub.close();
  server.stop(true);
});

describe("POST /scans", () => {
  test("ohne oder mit falschem Token: 401", async () => {
    expect((await postScan(scan(100), "falsch")).status).toBe(401);
    const res = await fetch(url("/scans"), { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  test("ohne konfigurierten Token sind Uploads aus", async () => {
    ctx.config = loadConfig({});
    expect((await postScan(scan(100))).status).toBe(503);
  });

  test("ungültige Daten: 400 mit Grund", async () => {
    const res = await postScan({ ...scan(100), items: [{ itemId: 4, minBuyout: -1 }] });
    expect(res.status).toBe(400);
    expect((await json(res)).error).toContain("items[0]");
  });

  test("speichert und fließt in die Prognose ein", async () => {
    const res = await postScan(scan(12_345));
    expect(await json(res)).toEqual({ stored: 1 });

    const body = await json(await fetch(url("/items/4/predictions?realm=eu")));
    expect(body.predictions).toHaveLength(1);
    expect(body.predictions[0].currentPrice).toBe(12_345);
    expect(body.predictions[0].action).toBe("buy");
  });
});

describe("GET-Endpoints", () => {
  test("/predictions filtert nach action", async () => {
    const all = await json(await fetch(url("/predictions")));
    expect(all.predictions.length).toBeGreaterThan(0);
    const holds = await json(await fetch(url("/predictions?action=hold")));
    expect(holds.predictions).toHaveLength(0);
    expect((await fetch(url("/predictions?action=quatsch"))).status).toBe(400);
  });

  test("/events liefert Status und Fenster", async () => {
    const [event] = await json(await fetch(url("/events")));
    expect(event.status).toBe("upcoming");
    expect(event.buyUntil).toBe("2026-12-05");
    expect(event.sellFrom).toBe("2026-12-08");
  });

  test("/export/addon.lua: Version 2, pro Item Normalpreis, Schwellen und Prognose", async () => {
    seedMarket();
    const res = await fetch(url("/export/addon.lua"));
    expect(res.headers.get("content-type")).toContain("lua");
    const lua = await res.text();
    expect(lua).toContain("WAHP_DATA = {");
    expect(lua).toContain("version = 2,");
    expect(lua).toContain(`scannedAt = ${Math.floor(LAST / 1000)},`);
    expect(lua).toContain("margin = 0.2, minProfit = 500, ahCut = 0.05,");
    // Pestblüte: 30s × 0,95 / 1,2 = 23s 75c, aber mindestens 5s Gewinn: Kaufen bis 23s 50c
    expect(lua).toContain('[4] = { name = "Pestblüte", cat = "unknown", action = "buy", reason = "dip", now = 2000, normal = 3000, buy = 2350, sell = ');
    expect(lua).toContain('why = "Raids → Mungo → Pestblüte: Raid-Release"');
    expect(lua).toContain('[77] = { name = "Kupferbarren", cat = "trade", action = "sell", reason = "spike", now = 7500, normal = 5000, buy = 3958, sell = 6000,');
  });

  test("/signals: was jetzt zu tun ist, Verkaufen zuerst, filterbar", async () => {
    seedMarket();
    const all = await json(await fetch(url("/signals")));
    expect(all.signals.map((p: Prediction) => [p.itemId, p.action])).toEqual([[77, "sell"], [4, "buy"]]);
    const buys = await json(await fetch(url("/signals?action=buy")));
    expect(buys.signals).toHaveLength(1);
    expect(buys.signals[0].market).toMatchObject({ normal: 3000, buyBelow: 2350, sellAbove: expect.any(Number), profit: 850, reason: "dip", days: 4 });
    expect((await fetch(url("/signals?action=quatsch"))).status).toBe(400);
  });

  test("ungültiger Realm: 400", async () => {
    expect((await fetch(url("/predictions?realm=../../etc"))).status).toBe(400);
  });

  test("unbekannte Route: 404", async () => {
    expect((await fetch(url("/gibts-nicht"))).status).toBe(404);
  });
});

describe("Engine + Live", () => {
  test("Alerts nur, wenn ein Item auf jetzt kaufen oder verkaufen springt, nicht bei jedem Durchlauf", () => {
    seedMarket();
    const first = runEngine(ctx, NOW);
    expect(first.alerts.map((a) => [a.itemId, a.action, a.previousAction])).toEqual([[77, "sell", null], [4, "buy", null]]);
    expect(runEngine(ctx, NOW).alerts).toHaveLength(0);

    // Neuer Scan: Pestblüte wieder normal (vor dem Raid: investieren, kein Alert), Kupfer weiter teuer
    ctx.repo.insertScan("eu", "test", NOW - 60_000, [{ itemId: 4, minBuyout: 3000, quantity: 20 }, { itemId: 77, minBuyout: 7600, quantity: 20 }]);
    expect(runEngine(ctx, NOW).alerts).toHaveLength(0);
    expect(ctx.repo.getAction("eu", 4, "market")).toBe("invest");
    // Pestblüte wieder billig: neuer Alert
    ctx.repo.insertScan("eu", "test", NOW - 30_000, [{ itemId: 4, minBuyout: 1900, quantity: 20 }, { itemId: 77, minBuyout: 7600, quantity: 20 }]);
    expect(runEngine(ctx, NOW).alerts.map((a) => [a.itemId, a.action, a.previousAction])).toEqual([[4, "buy", "invest"]]);
    expect(ctx.repo.recentAlerts("eu", 500)).toHaveLength(3);
  });

  test("/stream schickt neue Alerts live raus", async () => {
    const res = await fetch(url("/stream?realm=eu"));
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toContain("verbunden");

    seedMarket();
    const { alerts } = runEngine(ctx, NOW);
    ctx.hub.broadcast(alerts);

    let received = "";
    while (!received.includes("Pestblüte")) received += decoder.decode((await reader.read()).value);
    expect(received).toContain("event: alert");
    await reader.cancel();
  });
});

describe("Startseite und Rückblick: die besten Signale", () => {
  test("Startseite: Top-Listen jetzt verkaufen, jetzt kaufen, investieren; alle Signale hinter einem Knopf", async () => {
    seedMarket();
    ctx.repo.setItemMeta(4, { icon: null, quality: null, name: null, kind: "trade" }, NOW); // Pestblüte: Handwerkswaren
    const html = await (await fetch(url("/"))).text();
    const focus = html.split('data-view="focus"')[2]!.split('<div class="catview"')[0]!; // [1] ist der Knopf
    const sells = focus.split("💰 Jetzt verkaufen")[1]!.split("</section>")[0]!;
    expect(sells).toContain("teurer als sonst");
    expect(sells).toContain('<span class="pos">1</span>');
    expect(sells).toContain('<span class="name">Kupferbarren</span>');
    expect(sells).toContain('<span class="badge">+50 %</span>');
    expect(sells).toContain('<span class="usual">sonst <span class="s">50</span></span>');
    expect(sells).toContain('<span class="gain">+<span class="s">23</span> <span class="c">75</span>/Stk</span>');
    const buys = focus.split("🛒 Jetzt kaufen")[1]!.split("</section>")[0]!;
    expect(buys).toContain('<span class="name">Pestblüte</span>');
    expect(buys).toContain('<span class="badge">−33 %</span>');
    expect(buys).toContain('<span class="cat" title="Handwerkswaren">🧱</span>');
    expect(buys).toContain("33 % unter dem Normalpreis (30s). Zum Normalpreis wieder eingestellt bleiben nach AH-Gebühr 8s pro Stück.");
    expect(focus.split("📈 Investieren")[1]!.split("</section>")[0]).toContain("Gerade nichts.");
    expect(html).toContain('<button class="catbtn" type="button" data-view="focus" aria-pressed="true">🎯 Fokus<span class="n">2</span></button>');
    expect(html).toContain("Kaufen ab 20 % und 5s Gewinn pro Stück nach AH-Gebühr.");
    expect(html).toContain('<div class="all" hidden>');
    expect(html.indexOf("Jetzt verkaufen")).toBeLessThan(html.indexOf('<div class="all" hidden>'));
    expect(html).not.toContain("Echte Bewegung");
  });

  test("BoE-Ausrüstung fliegt raus, außer eine Handwerksverfügung verlangt sie", async () => {
    // Rüstung ohne und mit Verfügung, dazu die Verfügung selbst
    seedHistory(ctx.repo, "eu", LAST, [
      { itemId: 4, prices: [3000, 3000, 3000, 3000], classId: 7 },
      { itemId: 20, prices: [50000, 50000, 50000, 50000], quantity: 3, name: "Feuerschutz", classId: 4 },
      { itemId: 10, prices: [40000, 40000, 40000, 40000], quantity: 3, name: "Flask A", classId: 2 },
      { itemId: 999, prices: [900, 900, 900, 900], quantity: 5, name: "Handwerksverfügung: Flask A" },
    ]);
    const signals = signalsFor(ctx, "eu", NOW);
    const by = new Map(signals.map((p) => [p.itemId, p]));
    expect(by.get(4)?.category).toBe("trade");
    expect(by.has(20)).toBe(false); // Rüstung ohne Verwendung: raus
    expect(by.get(10)).toMatchObject({ category: "gear", uses: ["Handwerksverfügung: Flask A"] }); // bleibt, weil verlangt
    const lua = toAddonLua(signals, { realm: "eu", generatedAt: NOW, margin: 0.2, minProfit: 500, ahCut: 0.05 });
    expect(lua).toContain('cat = "gear", uses = "Handwerksverfügung: Flask A"');
    expect(lua).not.toContain("[20] =");
  });

  test("Startseite: mit Scans aus der Vorwoche erscheint, was wirklich gestiegen ist", async () => {
    ctx = makeContext();
    await postScan(scan(3000, Math.floor((NOW - 8 * DAY) / 1000)));
    await postScan(scan(6000));
    const html = await (await fetch(url("/"))).text();
    const moved = html.split("Echte Bewegung seit letzter Woche")[1]!;
    expect(moved.split("🔻 Gefallen")[0]).toContain('<span class="name">Pestblüte</span>');
    expect(moved.split("🔻 Gefallen")[0]).toContain('<span class="chg">+100 %</span>');
    expect(moved.split("🔻 Gefallen")[1]).toContain("Nichts Auffälliges.");
  });

  test("Discord-Rückblick: nummerierte Karten, Gewinner und Verlierer getrennt", () => {
    const p = (i: number, action: "buy" | "sell"): Prediction => ({
      source: "ai", realm: "eu", itemId: i, itemName: `Item ${i}`, eventId: "ai", eventName: "x", eventDate: null, action,
      impact: action === "buy" ? 0.5 : -0.4, confidence: 0.6, netUpside: action === "buy" ? 0.4 : -0.45, currentPrice: 10_000 * i,
      baselinePrice: null, expectedPeakPrice: 12_000 * i, priceBasis: "current", buyUntil: "2026-12-05", sellFrom: null, sellTo: "2026-12-01", drivers: [],
    });
    const top = { winners: [1, 2, 3].map((i) => p(i, "buy")), losers: [4, 5].map((i) => p(i, "sell")) };
    const [win, lose] = weeklyMessages("eu-alliance", top, { publicUrl: "https://wahp.example.com" }, NOW);
    expect(win!.embeds.map((e) => e.title)).toEqual(["1. Item 1", "2. Item 2", "3. Item 3"]);
    expect(win!.embeds[0]!.author!.name).toBe("🛒 TOP 10 DER WOCHE · kaufen");
    expect(lose!.embeds[0]!.author!.name).toBe("💰 TOP 10 DER WOCHE · verkaufen");
    expect(lose!.embeds[0]!.color).toBe(0xe74c3c);
    expect(lose!.embeds.at(-1)!.footer!.text).toBe("eu-alliance · alle Signale auf wahp.example.com");
    expect(weeklyMessages("eu", { winners: top.winners, losers: [] })).toHaveLength(1);
  });

  test("Rückblick nur montags ab 9 Uhr Berlin, höchstens einmal pro Woche, und wird verschickt", async () => {
    const monday9 = Date.parse("2026-11-23T08:00:00Z"); // 09:00 MEZ
    expect(digestDue(monday9, null)).toBe(true);
    expect(digestDue(monday9 - 60_000, null)).toBe(false); // 08:59
    expect(digestDue(Date.parse("2026-11-22T12:00:00Z"), null)).toBe(false); // Sonntag
    expect(digestDue(monday9 + 3_600_000, monday9)).toBe(false); // schon verschickt
    expect(digestDue(monday9 + 7 * DAY, monday9 + 15 * 60_000)).toBe(true); // nächste Woche
    expect(digestDue(Date.parse("2026-06-01T07:00:00Z"), null)).toBe(true); // Sommerzeit: 09:00 MESZ

    ctx = makeContext();
    seedMarket();
    ctx.repo.setItemMeta(4, { icon: null, quality: null, name: null, kind: "trade" }, NOW); // Pestblüte: Handwerkswaren
    const posted: any[] = [];
    const fakeFetch = (async (target: string, init?: RequestInit) => {
      if (String(target).includes("wowhead")) return new Response(null, { status: 404 });
      posted.push(JSON.parse(init!.body as string));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const config = { ...ctx.config, discordWebhookUrl: "https://discord.test/hook", publicUrl: "https://wahp.example.com" };
    const n = await sendWeeklyDigest({ repo: ctx.repo, knowledge: ctx.knowledge, config, fetchImpl: fakeFetch, sleep: async () => {} }, NOW);
    expect(n).toBe(2);
    expect(posted).toHaveLength(2);
    expect(posted[0].embeds[0].author.name).toBe("🛒 TOP 10 DER WOCHE · kaufen");
    expect(posted[0].embeds[0].title).toBe("1. 🧱 Pestblüte");
    expect(posted[1].embeds[0].author.name).toBe("💰 TOP 10 DER WOCHE · verkaufen");
    expect(posted[0].embeds.length).toBeLessThanOrEqual(10);
    expect(ctx.repo.getMeta("weekly_digest_sent_at")).toBe(String(NOW));
  });
});

describe("Startseite", () => {
  test("ohne READ_TOKEN: Karten mit Wowhead-Link, Icon sobald bekannt, Verkaufen-Tab zuerst", async () => {
    seedMarket();
    const res = await fetch(url("/"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    let html = await res.text();
    expect(html).toContain("<h1><span class=\"live\"></span>AH-Prognose</h1>");
    expect(html).toContain("🌍 <b>eu</b>");
    expect(html.indexOf('data-panel="sell"')).toBeLessThan(html.indexOf('data-panel="buy"'));
    expect(html.indexOf('data-panel="buy"')).toBeLessThan(html.indexOf('data-panel="invest"'));
    const sell = html.split('id="sell"')[1]!.split('id="buy"')[0]!;
    expect(sell).toContain('<article class="card sell" data-name="kupferbarren" data-views="focus trade all">');
    const buy = html.split('id="buy"')[1]!.split('id="invest"')[0]!;
    expect(buy).toContain('<article class="card buy" data-name="pestblüte" data-views="all">'); // ohne Kategorie nur unter Alle
    expect(buy).toContain('href="https://www.wowhead.com/forever/de/item=4"');
    expect(buy).toContain('<span class="icon none">P</span>'); // noch kein Icon
    expect(buy).toContain('<span class="badge">−33 %</span>');
    expect(html.split('id="invest"')[1]).toContain("Gerade nichts.");
    expect(html).toContain("wow.zamimg.com/js/tooltips.js");

    ctx.repo.setIcon(4, "inv_misc_herb_17", 1, null, NOW);
    html = await (await fetch(url("/"))).text();
    expect(html).toContain('src="https://wow.zamimg.com/images/wow/icons/large/inv_misc_herb_17.jpg"');
    expect((await fetch(url("/favicon.ico"))).status).toBe(204);
  });

  test("mit READ_TOKEN: ohne Token nur das Formular, mit Token Daten und Links mit Token", async () => {
    ctx = { ...makeContext(), config: loadConfig({ INGEST_TOKEN: TOKEN, READ_TOKEN: "le<s>en", DEFAULT_REALM: "eu" }) };
    seedMarket();
    const locked = await (await fetch(url("/"))).text();
    expect(locked).toContain('name="token"');
    expect(locked).not.toContain("pestblüte");
    expect(await (await fetch(url("/?token=falsch"))).text()).toContain("Der Token stimmt nicht");

    const open = await (await fetch(url(`/?token=${encodeURIComponent("le<s>en")}`))).text();
    expect(open).toContain('data-name="pestblüte"');
    expect(open).not.toContain("le<s>en");
  });
});

describe("READ_TOKEN fürs Netz", () => {
  test("ohne Token offen, mit Token nur mit READ_TOKEN oder INGEST_TOKEN lesbar, /health immer", async () => {
    expect((await fetch(url("/predictions"))).status).toBe(200);

    ctx = { ...makeContext(), config: loadConfig({ INGEST_TOKEN: TOKEN, READ_TOKEN: "lesen", DEFAULT_REALM: "eu" }) };
    const get = (path: string, token?: string) =>
      fetch(url(path), token ? { headers: { authorization: `Bearer ${token}` } } : undefined).then((r) => r.status);

    for (const path of ["/predictions", "/signals", "/events", "/brief", "/assessments", "/alerts", "/items/4/predictions", "/export/addon.lua", "/stream"]) {
      expect(await get(path)).toBe(401);
      expect(await get(path, "falsch")).toBe(401);
    }
    expect(await get("/predictions", "lesen")).toBe(200);
    expect(await get("/predictions", TOKEN)).toBe(200); // Companion schickt den INGEST_TOKEN
    expect(await get("/predictions?token=lesen")).toBe(200); // Browser
    expect(await get("/predictions?token=lese")).toBe(401);
    expect(await get("/health")).toBe(200);
    expect((await postScan(scan(3000))).status).toBe(200); // Hochladen weiter mit INGEST_TOKEN
  });
});

describe("Discord", () => {
  const ai = (over: Partial<Prediction> = {}): Prediction => ({
    source: "ai", realm: "eu-alliance", itemId: 13468, itemName: "Schwarzer Lotus", eventId: "ai", eventName: "Mehr Spieler auf 60",
    eventDate: null, action: "sell", impact: -0.3, confidence: 0.7, netUpside: -0.33, currentPrice: 950_000, baselinePrice: null,
    expectedPeakPrice: 665_000, priceBasis: "current", buyUntil: null, sellFrom: null, sellTo: "2026-12-05",
    drivers: [{ chain: "", reason: "Mehr Lotus-Farmer.", impact: -0.3, confidence: 0.7 }], ...over,
  });
  const alertOf = (p: Prediction, realm = p.realm): Alert => ({ id: 1, ts: NOW, realm, itemId: p.itemId, eventId: p.eventId, action: p.action, previousAction: null, prediction: { ...p, realm } });

  test("eine Karte pro Item: Wowhead-Link, Icon, zwei kurze Zeilen, Verkaufen zuerst", () => {
    seedMarket();
    const { alerts } = runEngine(ctx, NOW);
    const icons = new Map([[4, "inv_misc_herb_17"]]);
    const [msg, ...rest] = discordMessages(alerts, { icons, publicUrl: "https://wahp.example.com/" });
    expect(rest).toHaveLength(0); // ein Realm, eine Nachricht
    expect(msg!.embeds.map((e) => e.author?.name)).toEqual(["💰 JETZT VERKAUFEN · 1", "🛒 JETZT KAUFEN · 1"]);
    const copper = msg!.embeds[0]!;
    expect(copper.title).toBe("🧱 Kupferbarren");
    expect(copper.description).toBe("💰 **+50 %** · 75s (sonst 50s)\n+23s/Stk · ●●●○○");
    const pest = msg!.embeds.find((e) => e.title === "Pestblüte")!;
    expect(pest).toMatchObject({ url: "https://www.wowhead.com/forever/de/item=4", color: 0x2ecc71, thumbnail: { url: "https://wow.zamimg.com/images/wow/icons/large/inv_misc_herb_17.jpg" } });
    expect(pest.description).toBe("🛒 **−33 %** · 20s → 30s\n+8s/Stk · ●●●○○");
    expect(msg!.embeds.filter((e) => e.thumbnail)).toHaveLength(1); // nur wo ein Icon bekannt ist
    const last = msg!.embeds.at(-1)!;
    expect(last.timestamp).toBe(new Date(NOW).toISOString());
    expect(last.footer!.text).toBe("eu · ●●●○○ Sicherheit");
    expect(msg!.embeds.every((e) => !e.description.includes("Warum"))).toBe(true);
  });

  test("Zeilen für Handelssignale: Investieren, KI erwartet Verfall, kaum Angebot", () => {
    const base = ai({ source: "market", currentPrice: 34_000, impact: -0.1, confidence: 0.6 });
    const market = (over: Partial<NonNullable<Prediction["market"]>>) => ({
      normal: 38_000, days: 6, trend: 0, buyBelow: null, sellAbove: 45_600, investBelow: 35_500, noBuy: null, target: 44_800, vendorSell: null, vendorBuy: null,
      nowMin: 34_000, quantity: 90, usualQty: 85, thin: false, scannedAt: NOW, profit: 8_560, reason: "event" as const, ...over,
    });
    const forecast = { source: "ai" as const, change: 0.18, confidence: 0.6, event: "Onyxia", reason: "Raid." };
    expect(itemLines({ ...base, action: "invest", buyUntil: "2026-12-05", market: market({}), forecast })).toEqual(["📈 **+18 %** · 3g 40s → 4g 48s", "+85s/Stk · ⏳ 05.12. · ●●●○○ 🤖"]);
    expect(itemLines({ ...base, action: "sell", market: market({ reason: "drop", target: 26_600, profit: 0 }), forecast: { ...forecast, change: -0.3 } })[0]).toBe("📉 **KI −30 %** · 3g 40s → 2g 66s");
    expect(itemLines({ ...base, action: "sell", currentPrice: 150_000, market: market({ reason: "thin", profit: 18_050 }) })[0]).toBe("🏷️ **Kaum Angebot** · 15g (sonst 3g 80s)");
  });

  test("Zeilen: fallender Preis, ohne Preis, Peak-Verkauf, Kurzformen", () => {
    expect(itemLines(ai())).toEqual(["📉 **−30 %** · 95g → 66g 50s", "⏳ 05.12. · ●●●●○ 🤖"]);
    expect(itemLines(ai({ sellTo: null, currentPrice: null }))).toEqual(["📉 **−30 %**", "⏳ jetzt · ●●●●○ 🤖"]);
    expect(itemLines(ai({ source: "rules", impact: 0.6, currentPrice: 22_000, sellTo: "2026-12-19", confidence: 0.1 }))).toEqual(["💰 **Peak** · 2g 20s", "⏳ 19.12. · ●○○○○"]);
    expect([1_234_567, 10_000, 4_000, 35].map(shortGold)).toEqual(["123g", "1g", "40s", "35c"]);
    expect(dots(0)).toBe("●○○○○");
    expect(dots(1)).toBe("●●●●●");
  });

  test("Verkaufen zuerst: höchstens 6 Verkaufs- und 4 Kaufkarten, nach Gold sortiert", () => {
    const sells = Array.from({ length: 9 }, (_, i) => alertOf(ai({ itemId: 100 + i, itemName: `Verkauf ${i}`, currentPrice: 10_000 * (i + 1) })));
    const buys = Array.from({ length: 5 }, (_, i) => alertOf(ai({ action: "buy", itemId: 200 + i, itemName: `Kauf ${i}`, impact: 0.5, netUpside: 0.4, buyUntil: "2026-12-05" })));
    const [msg] = discordMessages([...buys, ...sells]);
    expect(msg!.embeds).toHaveLength(10);
    expect(msg!.embeds.map((e) => e.title).slice(0, 6)).toEqual(["Verkauf 8", "Verkauf 7", "Verkauf 6", "Verkauf 5", "Verkauf 4", "Verkauf 3"]);
    expect(msg!.embeds[0]!.author!.name).toBe("💰 JETZT VERKAUFEN · 9");
    expect(msg!.embeds[6]!.author!.name).toBe("🛒 JETZT KAUFEN · 5");
    expect(msg!.embeds[6]!.color).toBe(0x2ecc71);
    expect(msg!.embeds.at(-1)!.footer!.text).toBe("eu-alliance · +4 weitere · ●●●○○ Sicherheit");
  });

  test("sortiert nach Gold pro Stück: Lotus mit -30 % vor der Kiste für 97c mit -70 %", () => {
    const crate = ai({ itemId: 3, itemName: "Abgefangene Kiste", impact: -0.7, currentPrice: 97, expectedPeakPrice: 29, confidence: 0.65, eventName: "x" });
    const [msg] = discordMessages([alertOf(crate), alertOf(ai())]);
    expect(msg!.embeds.map((e) => e.title)).toEqual(["Schwarzer Lotus", "Abgefangene Kiste"]);
  });

  test("schickt Embeds ohne Erwähnungen, eine Nachricht pro Realm", async () => {
    seedMarket();
    const { alerts } = runEngine(ctx, NOW);
    const calls: Array<{ embeds: unknown[]; allowed_mentions: unknown; username: string }> = [];
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(init.body as string));
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const twoRealms = [...alerts, ...alerts.map((a) => ({ ...a, realm: "eu-alliance" }))];
    await sendDiscord("https://discord.test/webhook", twoRealms, fakeFetch);
    expect(calls).toHaveLength(2);
    expect(calls[0]!.allowed_mentions).toEqual({ parse: [] });
    expect(calls[0]!.username).toBe("AH-Prognose");
    expect(calls[0]!.embeds.length).toBeGreaterThan(0);
  });

  const perRealm = (n: number) => Array.from({ length: n }, (_, i) => alertOf(ai(), `realm-${i}`));

  test("Rate-Limit: wartet bei leerem Kontingent und bei 429, nichts geht verloren", async () => {
    const many = perRealm(12);
    const sent: string[] = [];
    const waits: number[] = [];
    let n = 0;
    const fakeFetch = (async (_url: string, init: RequestInit) => {
      n += 1;
      // Zweite Anfrage wird gebremst, nach jeder fünften ist das Kontingent leer
      if (n === 2) return Response.json({ message: "You are being rate limited.", retry_after: 0.25, global: false }, { status: 429 });
      sent.push(JSON.parse(init.body as string).embeds[0].footer.text);
      const headers = sent.length % 5 === 0 ? { "x-ratelimit-remaining": "0", "x-ratelimit-reset-after": "1.5" } : undefined;
      return new Response(null, { status: 204, headers });
    }) as unknown as typeof fetch;
    await sendDiscord("https://discord.test/webhook", many, fakeFetch, async (ms) => void waits.push(ms));

    expect(sent).toHaveLength(12);
    expect(new Set(sent).size).toBe(12);
    expect(waits[0]).toBe(250);
    expect(waits.filter((w) => w === 1500)).toHaveLength(2);
  });

  test("gelöschter Webhook: abbrechen statt jede Nachricht einzeln scheitern lassen", async () => {
    let n = 0;
    const fakeFetch = (async () => {
      n += 1;
      return Response.json({ message: "Unknown Webhook", code: 10015 }, { status: 404 });
    }) as unknown as typeof fetch;
    await sendDiscord("https://discord.test/webhook", perRealm(12), fakeFetch, async () => {});
    expect(n).toBe(1);
  });
});
