-- Aufruf (Lua 5.1, wie im Client):
--   lua5.1 addon/tests/run.lua test                   Unit-Tests
--   lua5.1 addon/tests/run.lua scan <sv-datei>        Scan simulieren, SavedVariables schreiben
--   lua5.1 addon/tests/run.lua tooltip <data.lua> <id> Tooltip-Zeilen für ein Item ausgeben
local here = arg[0]:match("^(.*)/[^/]*$") or "."
package.path = here .. "/?.lua;" .. package.path
local ADDON_DIR = here .. "/../WowAhPrediction"

local function fresh(opts)
  package.loaded.harness = nil
  local H = require("harness")
  local ns = H.loadAddon(ADDON_DIR, opts)
  return H, ns
end

local function openAhAndScan(H, ns)
  H.fire("AUCTION_HOUSE_SHOW")
  ns.startScan()
  H.fire(H.api == "modern" and "REPLICATE_ITEM_LIST_UPDATE" or "AUCTION_ITEM_LIST_UPDATE")
  H.runTimers(0)
end

-- 100 Pestblüte zu 40s, eine verramschte zu 1s, 20 Schwarzer Lotus.
local SAMPLE = {
  { 13466, 20, 20 * 4000, "Pestblüte" },
  { 13466, 20, 20 * 4200, "Pestblüte" },
  { 13466, 60, 60 * 4500, "Pestblüte" },
  { 13466, 1, 100, "Pestblüte" },
  { 13468, 1, 950000, "Schwarzer Lotus" },
  { 13468, 1, 990000, "Schwarzer Lotus" },
  { 2589, 20, 0, "Leinenstoff" }, -- nur Gebot, kein Sofortkauf: wird ignoriert
}

local tests = {}
local function test(name, fn) tests[#tests + 1] = { name, fn } end
local function eq(a, b, msg)
  if a ~= b then error((msg or "") .. ": erwartet " .. tostring(b) .. ", bekommen " .. tostring(a), 2) end
end
local function contains(s, part)
  if not string.find(s, part, 1, true) then error(("%q enthält nicht %q"):format(s, part), 2) end
end

test("summarize: Mindestpreis, Marktpreis über die günstigsten 15 %, Menge", function()
  local _, ns = fresh()
  local agg = {}
  for _, a in ipairs(SAMPLE) do ns.addAuction(agg, a[1], a[2], a[3]) end
  local out, n = ns.summarize(agg)
  eq(n, 2, "Items")
  eq(out[13466].min, 100, "min")
  eq(out[13466].q, 101, "Menge")
  -- 15 % von 101 = 15.15 Stück: 1 × 100 + 14.15 × 4000
  eq(out[13466].mkt, math.floor((100 + 14.15 * 4000) / 15.15 + 0.5), "mkt")
  eq(out[13468].mkt, 950000, "Lotus mkt")
  eq(out[2589], nil, "Gebot ohne Buyout")
end)

for _, api in ipairs({ "legacy", "modern" }) do
  test("Komplett-Scan über die " .. api .. "-API landet in WAHP_DB", function()
    local H, ns = fresh({ api = api })
    H.auctions = SAMPLE
    openAhAndScan(H, ns)
    local scan = WAHP_DB.scans[1]
    assert(scan, "kein Scan gespeichert")
    eq(scan.realm, "Everlook")
    eq(scan.faction, "Alliance")
    eq(scan.region, 3)
    eq(scan.auctions, #SAMPLE)
    eq(scan.itemCount, 2)
    eq(scan.items[13468].min, 950000)
    if api == "legacy" then eq(H.queried[7], true, "getAll") end
    contains(H.chat[#H.chat], "Scan fertig")
    -- Item-Infos landen global, nicht im Scan; Gebots-Auktionen ohne Buyout nicht
    eq(WAHP_DB.itemInfo[13466].n, "Pestblüte")
    eq(WAHP_DB.itemInfo[13466].ql, 1)
    eq(WAHP_DB.itemInfo[13466].c, "Handwerkswaren/Kräuter")
    eq(WAHP_DB.itemInfo[13466].cls, 7, "Itemklasse")
    eq(WAHP_DB.itemInfo[13466].sub, 9, "Unterklasse")
    eq(WAHP_DB.itemInfo[2589], nil, "nur Gebot")
  end)
end

test("Scan ohne offenes AH wird abgelehnt", function()
  local H, ns = fresh()
  ns.startScan()
  contains(H.chat[#H.chat], "Öffne zuerst das Auktionshaus")
  eq(#WAHP_DB.scans, 0)
end)

test("15-Minuten-Sperre wird respektiert", function()
  local H, ns = fresh()
  H.canQueryAll = false
  H.fire("AUCTION_HOUSE_SHOW")
  ns.startScan()
  contains(H.chat[#H.chat], "nur alle 15 Minuten")
end)

test("AH schließen bricht den Scan ab", function()
  local H, ns = fresh()
  H.auctions = SAMPLE
  H.fire("AUCTION_HOUSE_SHOW")
  ns.startScan()
  H.fire("AUCTION_HOUSE_CLOSED")
  H.fire("AUCTION_ITEM_LIST_UPDATE")
  H.runTimers(0)
  eq(#WAHP_DB.scans, 0)
  contains(H.chat[#H.chat], "abgebrochen")
end)

test("es werden höchstens MAX_SCANS Scans aufgehoben", function()
  local H, ns = fresh()
  H.auctions = SAMPLE
  for _ = 1, ns.MAX_SCANS + 2 do openAhAndScan(H, ns) end
  eq(#WAHP_DB.scans, ns.MAX_SCANS)
end)

-- Data.lua v2: pro Item Normalpreis und Schwellen (Kupfer pro Stück), wie vom Server
local function data(items, extra)
  local d = { version = 2, realm = "eu-alliance", generatedAt = os.time(), scannedAt = os.time() - 60, margin = 0.2, minProfit = 500, ahCut = 0.05, items = items }
  for k, v in pairs(extra or {}) do d[k] = v end
  return d
end

-- Pestblüte: jetzt 34s, normal 45s, Kaufen bis 35s -> KAUFEN
local HERB = { name = "Pestblüte", cat = "trade", now = 3400, normal = 4500, buy = 3500, sell = 5400, conf = 0.86, days = 6, qty = 400, usualQty = 380 }
-- Schwarzer Lotus: jetzt 13g, normal 8g 80s -> VERKAUFEN, 48 % über normal
local LOTUS = { name = "Schwarzer Lotus", cat = "trade", now = 130000, normal = 88000, buy = 70000, sell = 105600, conf = 0.86, days = 6, qty = 40, usualQty = 50 }
-- Arkanitbarren: KI erwartet +18 % bis zum Raid -> INVESTIEREN
local BAR = {
  name = "Arkanitbarren", cat = "trade", now = 342000, normal = 380000, sell = 448400, invest = 354700, target = 448400, conf = 0.6, days = 6, qty = 90, usualQty = 85,
  ai = { change = 0.18, conf = 0.6, event = "Onyxia 9.12. → Feuerschutz", why = "Raid braucht Feuerschutz.", src = "ai", buyBy = "2026-12-05", sellFrom = "2026-12-09", sellTo = "2026-12-19" },
}
-- Kiste der Handwerks-Fraktion: KI erwartet -30 % vom heutigen Preis -> VERKAUFEN, kein Kaufen
local CRATE = {
  name = "Abgefangene Kiste", cat = "faction", uses = "Craftsman's Writ: Kiste", now = 9700, normal = 9000, sell = 7875, noBuy = "forecast", conf = 0.65, days = 5, qty = 30, usualQty = 28,
  ai = { change = -0.3, conf = 0.65, event = "Writs brechen ein", why = "Händlerware ohne Abnehmer.", src = "ai" },
}

test("Tooltip: Aktion, jetzt und normal, Kaufen bis / Verkaufen ab, Begründung mit Shift", function()
  local H = fresh()
  WAHP_DATA = data({ [13466] = HERB })
  local lines = H.hoverItem(13466)
  contains(lines[2][1], "KAUFEN")
  contains(lines[2][1], "24 % unter normal · +0g 8s 75c/Stk")
  eq(lines[3][1], "Jetzt 0g 34s 0c · Normal 0g 45s 0c")
  eq(lines[4][1], "Kaufen bis 0g 35s 0c · Verkaufen ab 0g 54s 0c")
  eq(lines[5][1], "(Shift: Begründung)")

  H.shift = true
  lines = H.hoverItem(13466)
  eq(lines[5][1], "Warum: 24 % unter dem Normalpreis. Zum Normalpreis wieder eingestellt bleiben nach AH-Gebühr 0g 8s 75c pro Stück.")
end)

test("Echtzeit: Der eigene Scan ist frischer als Data.lua, das Signal dreht sofort", function()
  local H, ns = fresh()
  WAHP_DATA = data({ [13466] = HERB })
  eq(ns.collect("buy")[1].itemId, 13466, "laut Data.lua billig")
  -- Neuer Scan: Pestblüte ist auf 60s gestiegen, also über "Verkaufen ab 54s"
  WAHP_DB.scans = { { scannedAt = WAHP_DATA.scannedAt + 600, items = { [13466] = { min = 5900, mkt = 6000, q = 300 } } } }
  eq(#ns.collect("buy"), 0)
  local r = ns.collect("sell")[1]
  eq(r.itemId, 13466)
  eq(r.price, 6000)
  eq(r.fresh, true)
  contains(H.hoverItem(13466)[2][1], "VERKAUFEN|r  33 % über normal")
  -- Ein älterer eigener Scan zählt nicht
  WAHP_DB.scans[1].scannedAt = WAHP_DATA.scannedAt - 600
  eq(ns.collect("buy")[1].itemId, 13466)
  -- Im frischen Scan gar nicht im AH: kein Signal
  WAHP_DB.scans[1] = { scannedAt = WAHP_DATA.scannedAt + 600, items = {} }
  eq(#ns.collect("buy") + #ns.collect("sell"), 0)
  eq(H.hoverItem(13466)[3][1], "Gerade nicht im AH · Normal 0g 45s 0c")
end)

test("Kaum Angebot: Verkaufen rechnet höchstens mit dem 1,5-Fachen vom Normalpreis", function()
  local H, ns = fresh()
  -- normal 20s, sonst 300 im AH, jetzt nur 20 zu je 1g (jemand hat den Markt leer gekauft)
  WAHP_DATA = data({ [8154] = { name = "Skorpidschuppe", cat = "trade", now = 10000, normal = 2000, sell = 2400, conf = 0.86, days = 6, qty = 20, usualQty = 300 } })
  local r = ns.collect("sell")[1]
  eq(r.thin, true)
  eq(math.floor(r.profit + 0.5), 950, "(1,5 × 20s - 20s) × 0,95")
  contains(H.hoverItem(8154)[2][1], "VERKAUFEN|r  kaum Angebot")
end)

test("Tooltip warnt bei alten Daten und bleibt bei unbekannten Items leer", function()
  local H = fresh()
  WAHP_DATA = data({ [13466] = HERB }, { generatedAt = os.time() - 30 * 3600 })
  local lines = H.hoverItem(13466)
  contains(lines[#lines][1], "Daten sind 30 h alt")
  eq(#H.hoverItem(99999), 0)
end)

test("Tooltip: KI-Investition und erwarteter Verfall", function()
  local H = fresh()
  WAHP_DATA = data({ [12360] = BAR, [5] = CRATE })
  local lines = H.hoverItem(12360)
  contains(lines[2][1], "INVESTIEREN|r  KI +18 % bis 05.12. · +8g 39s 80c/Stk")
  eq(lines[4][1], "Investieren bis 35g 47s 0c · Verkaufen ab 44g 84s 0c")
  eq(lines[5][1], "KI: +18 % · Onyxia 9.12. → Feuerschutz")
  lines = H.hoverItem(5)
  contains(lines[2][1], "VERKAUFEN|r  KI erwartet -30 %")
  eq(lines[4][1], "Verkaufen ab 0g 78s 75c")
  H.shift = true
  lines = H.hoverItem(5)
  eq(lines[6][1], "Warum: KI erwartet -30 %. Händlerware ohne Abnehmer.")
end)

test("/wahp list: Verkaufen, Kaufen, Investieren im Fokus", function()
  local H = fresh()
  WAHP_DATA = data({ [13466] = HERB, [13468] = LOTUS, [12360] = BAR, [5] = CRATE })
  SlashCmdList.WAHP("list")
  contains(H.chat[1], "VERKAUFEN")
  contains(H.chat[1], "1 im Fokus") -- die Kiste ist Fraktion, nicht Fokus
  contains(H.chat[2], "Schwarzer Lotus")
  contains(H.chat[3], "KAUFEN")
  contains(H.chat[4], "Pestblüte")
  contains(H.chat[5], "INVESTIEREN")
  contains(H.chat[6], "Arkanitbarren")
end)

-- Fenster ---------------------------------------------------------------------

local function withData()
  WAHP_DATA = data({ [13466] = HERB, [13468] = LOTUS, [12360] = BAR, [5] = CRATE })
end

test("Fenster: vier Listen, nach Gewinn sortiert, Suche, Taschen, Details", function()
  local H, ns = fresh()
  withData()
  SlashCmdList.WAHP("")
  assert(WAHPFrame and WAHPFrame:IsShown(), "Fenster offen")
  ns.ui.catButtons.all:Click() -- die Kiste ist eine Fraktions-Kiste, im Fokus nicht dabei
  local rows = ns.ui.rows
  eq(rows[1].itemId, 13468, "Lotus (+3g 99s pro Stück) vor der Kiste (+6s 65c)")
  eq(rows[2].itemId, 5)
  eq(rows[3]:IsShown(), false)
  contains(rows[1].badge.text, "+48 %")
  contains(rows[1].sub.text, "13g 0s 0c")
  contains(rows[1].sub.text, "sonst|r 8g 80s 0c")
  contains(rows[1].sub.text, "+3g 99s 0c/Stk")
  contains(rows[1].name.text, "Schwarzer Lotus")
  contains(rows[2].badge.text, "KI -30 %")
  contains(rows[2].name.text, "KI")
  eq(rows[1].icon.texture, "icon-13468")
  contains(ns.ui.tabs[1].button.text, "Verkaufen")
  contains(ns.ui.tabs[1].button.text, "2")

  ns.ui.setTab("buy")
  eq(rows[1].itemId, 13466)
  contains(rows[1].badge.text, "-24 %")
  contains(rows[1].sub.text, "0g 34s 0c  |cff888888»|r  0g 45s 0c")
  eq(rows[2]:IsShown(), false)

  ns.ui.setTab("invest")
  eq(rows[1].itemId, 12360)
  contains(rows[1].badge.text, "+18 %")
  contains(rows[1].sub.text, "bis 05.12.")

  ns.ui.setTab("sell")
  ns.ui.search:SetText("lotus")
  ns.ui.search.scripts.OnTextChanged(ns.ui.search)
  eq(rows[1].itemId, 13468)
  eq(rows[2]:IsShown(), false)
  ns.ui.search:SetText("gibtsnicht")
  ns.ui.search.scripts.OnTextChanged(ns.ui.search)
  contains(ns.ui.empty.text, "Nichts gefunden")
  ns.ui.search:SetText("")
  ns.ui.search.scripts.OnTextChanged(ns.ui.search)

  H.bags = { [5] = 40, [12360] = 3 }
  ns.ui.setTab("bags")
  eq(rows[1].itemId, 5, "Verkaufen zuerst")
  contains(rows[1].sub.text, "40x")
  eq(rows[2].itemId, 12360)
  eq(rows[3]:IsShown(), false)

  rows[1]:Click()
  local why = ns.ui.details.why.text
  contains(why, "Verkaufen ab 0g 78s 75c")
  contains(why, "KI: Writs brechen ein")
  contains(why, "Händlerware ohne Abnehmer.")
  contains(why, "Verlangt von: Craftsman's Writ: Kiste")
  eq(ns.ui.details.link.text, "https://www.wowhead.com/forever/de/item=5")
  rows[1].scripts.OnEnter(rows[1])
  eq(GameTooltip.item, 5, "Item-Tooltip beim Drüberfahren")
end)

test("Fenster: Begründung hat einen festen Kasten über der Wowhead-Zeile, Rest im Tooltip", function()
  local _, ns = fresh()
  withData()
  SlashCmdList.WAHP("")
  ns.ui.catButtons.all:Click()
  ns.ui.rows[2]:Click() -- die Kiste: Schwellen, KI, "Verlangt von" und Begründung
  local d, f = ns.ui.details, WAHPFrame

  -- Kasten: oben und unten am Fenster verankert, hängt also nicht an der Textlänge
  local top, bottom = d.why.points.TOPLEFT, d.why.points.BOTTOMRIGHT
  assert(top and bottom, "zwei Anker")
  eq(top.rel, f, "oben am Fenster")
  eq(bottom.rel, f, "unten am Fenster")
  eq(bottom.relPoint, "TOPRIGHT")
  -- Wowhead-Zeile: Mitte über dem unteren Rand, Abstände hier von oben gerechnet
  local label = d.linkLabel.points.LEFT
  eq(label.rel, f)
  eq(label.relPoint, "BOTTOMLEFT")
  local linkTop = f.height - (label.y + d.link.height / 2)
  local linkBottom = f.height - (label.y - d.link.height / 2)
  assert(-bottom.y + 4 <= linkTop, ("Begründung endet bei %d, Wowhead-Zeile beginnt bei %d"):format(-bottom.y, linkTop))
  local scan = ns.ui.scanButton
  local scanTop = f.height - (scan.points.BOTTOMRIGHT.y + scan.height)
  assert(linkBottom <= scanTop, "Wowhead-Zeile über dem Scan-Knopf")
  assert(top.y - bottom.y >= 6 * 13.3, "Platz für 6 Zeilen")
  eq(d.why.maxLines, 6)

  -- Kurzes zuerst: Schwellen, KI, "Verlangt von", die lange Begründung zuletzt
  local text = d.why.text
  local t, e, u, w = text:find("Verkaufen ab", 1, true), text:find("KI: Writs brechen ein", 1, true), text:find("Verlangt von: Craftsman's Writ: Kiste", 1, true), text:find("Händlerware ohne Abnehmer.", 1, true)
  assert(t and e and u and w and t < e and e < u and u < w, "Reihenfolge: " .. text)

  -- Tooltip mit allem nur, wenn der Text abgeschnitten ist
  GameTooltip.lines, GameTooltip.shown = {}, false
  d.why.IsTruncated = function() return false end
  d.whyHover.scripts.OnEnter(d.whyHover)
  eq(GameTooltip.shown, false, "passt komplett: kein Tooltip")
  d.why.IsTruncated = function() return true end
  d.whyHover.scripts.OnEnter(d.whyHover)
  eq(GameTooltip.shown, true)
  eq(GameTooltip.lines[1][1], "Verkaufen ab 0g 78s 75c")
  eq(GameTooltip.lines[2][1], "KI: Writs brechen ein")
  eq(GameTooltip.lines[3][1], "Verlangt von: Craftsman's Writ: Kiste")
  eq(GameTooltip.lines[4][1], "KI erwartet -30 %. Händlerware ohne Abnehmer.")
  eq(GameTooltip.lines[4][5], true, "Begründung wird umgebrochen")
  d.whyHover.scripts.OnLeave(d.whyHover)
  eq(GameTooltip.shown, false)
end)

test("Fenster: Kategorie-Leiste filtert, Fokus ist Standard, Wahl bleibt gespeichert", function()
  local H, ns = fresh()
  local function sell(name, cat, uses) return { name = name, cat = cat, uses = uses, now = 13000, normal = 10000, sell = 12000, conf = 0.6, days = 6, qty = 50, usualQty = 50 } end
  WAHP_DATA = data({
    [13468] = LOTUS, [5] = CRATE,
    [6] = sell("Cindercloth Robe", "gear", "Craftsman's Writ: Cindercloth Robe"),
    [7] = sell("Feuerschutztrank", "consumable"),
    [8] = sell("Ohne Kategorie"),
  })
  SlashCmdList.WAHP("")
  local rows = ns.ui.rows
  eq(ns.uiState.cat, "focus")
  eq(rows[1].itemId, 13468, "Waren")
  eq(rows[2].itemId, 6, "Ausrüstung, die eine Verfügung verlangt")
  eq(rows[3]:IsShown(), false, "Kiste, Verbrauch und ohne Kategorie nicht im Fokus")
  contains(rows[2].name.text, "[Verfügung]")
  ns.ui.catButtons.faction:Click()
  eq(rows[1].itemId, 6, "Fraktion: verlangte Ausrüstung")
  eq(rows[2].itemId, 5, "Fraktion: die Kiste selbst")
  eq(rows[3]:IsShown(), false)
  ns.ui.catButtons.consumable:Click()
  eq(rows[1].itemId, 7)
  eq(rows[2]:IsShown(), false)
  ns.ui.catButtons.recipe:Click()
  contains(ns.ui.empty.text, "Gerade nichts in dieser Kategorie")
  ns.ui.catButtons.all:Click()
  eq(rows[5]:IsShown(), true, "Alle zeigt auch die ohne Kategorie")
  eq(WAHP_DB.settings.category, "all")
end)

test("alte Data.lua (Version 1): Fenster sagt, was zu tun ist, Tooltip bleibt leer", function()
  local H, ns = fresh()
  WAHP_DATA = { realm = "eu", generatedAt = os.time(), items = { [13466] = { { action = "buy", name = "Pestblüte" } } } }
  SlashCmdList.WAHP("")
  contains(ns.ui.empty.text, "Data.lua ist veraltet")
  eq(#H.hoverItem(13466), 0)
  H.bags = { [13466] = 5 }
  eq(#ns.collect("bags"), 0)
end)

test("Forever-Client: Itemklasse über C_Item, Münzen ohne alte globale Funktion", function()
  local H, ns = fresh()
  local instant = GetItemInfoInstant
  GetItemInfoInstant = nil
  C_Item = { GetItemInfoInstant = function(id) return instant(id) end }
  local coins = GetCoinTextureString
  GetCoinTextureString = nil
  C_CurrencyInfo = { GetCoinTextureString = function(c) return "C" .. c end }
  local ok, err = pcall(function()
    H.auctions = SAMPLE
    openAhAndScan(H, ns)
    eq(WAHP_DB.itemInfo[13466].cls, 7, "Klasse über C_Item")
    eq(ns.coinString(4250), "C4250")
    WAHP_DATA = data({ [13466] = HERB }, { scannedAt = os.time() + 3600 }) -- Server neuer als der Scan
    contains(H.hoverItem(13466)[3][1], "Jetzt C3400 · Normal C4500")
  end)
  GetItemInfoInstant, C_Item, GetCoinTextureString, C_CurrencyInfo = instant, nil, coins, nil
  assert(ok, err)
end)

test("Scan-Knopf: nur am AH, scannt, lädt nach Countdown neu, danach Cooldown", function()
  local H, ns = fresh({ api = "modern" })
  H.auctions = SAMPLE
  withData()
  SlashCmdList.WAHP("")
  local b = ns.ui.scanButton
  eq(b.enabled, false, "ohne AH aus")
  contains(b.text, "am Auktionshaus")
  H.fire("AUCTION_HOUSE_SHOW")
  eq(b.enabled, true)
  eq(b.text, "AH scannen")
  b:Click()
  contains(b.text, "Scanne")
  H.fire("REPLICATE_ITEM_LIST_UPDATE")
  H.runTimers(0)
  eq(#WAHP_DB.scans, 1)
  eq(b.text, "Abbrechen (Reload in 3)")
  eq(H.reloads, nil, "noch nicht")
  H.runTimers() -- Countdown läuft ab
  eq(H.reloads, 1)
  ns.ui.updateFooter()
  eq(b.enabled, false)
  eq(b.text, "Scan in 15 Min.")
end)

test("Scan-Knopf: Abbrechen verhindert den Reload, danach per Knopf neu laden", function()
  local H, ns = fresh({ api = "modern" })
  H.auctions = SAMPLE
  H.fire("AUCTION_HOUSE_SHOW")
  assert(WAHPFrame and WAHPFrame:IsShown(), "Fenster öffnet sich am AH von selbst")
  local b = ns.ui.scanButton
  b:Click()
  H.fire("REPLICATE_ITEM_LIST_UPDATE")
  H.runTimers(0)
  b:Click() -- Abbrechen
  H.runTimers()
  eq(H.reloads, nil, "kein Reload nach Abbrechen")
  eq(b.text, "Jetzt neu laden")
  b:Click()
  eq(H.reloads, 1)
end)

test("/wahp scan lädt nicht von selbst neu, /wahp auto schaltet das Öffnen am AH ab", function()
  local H, ns = fresh()
  H.auctions = SAMPLE
  SlashCmdList.WAHP("auto")
  contains(H.chat[#H.chat], "aus")
  H.fire("AUCTION_HOUSE_SHOW")
  eq(WAHPFrame, nil, "Fenster bleibt zu")
  ns.startScan()
  H.fire("AUCTION_ITEM_LIST_UPDATE")
  H.runTimers()
  eq(#WAHP_DB.scans, 1)
  eq(H.reloads, nil)
  contains(H.chat[#H.chat], "Nach /reload")
end)

test("modern-API: keine Antwort vom AH bricht nach einer Minute ab", function()
  local H, ns = fresh({ api = "modern" })
  H.fire("AUCTION_HOUSE_SHOW")
  ns.startScan()
  eq(ns.isScanning(), true)
  H.runTimers() -- REPLICATE_ITEM_LIST_UPDATE kommt nie
  eq(ns.isScanning(), false)
  contains(H.chat[#H.chat], "nicht geantwortet")
end)

local mode = arg[1] or "test"
if mode == "test" then
  local failed = 0
  for _, t in ipairs(tests) do
    WAHP_DATA, WAHP_DB, WAHPFrame, WAHPScroll = nil, nil, nil, nil
    local ok, err = pcall(t[2])
    print((ok and "ok   " or "FAIL ") .. t[1] .. (ok and "" or ("\n     " .. tostring(err))))
    if not ok then failed = failed + 1 end
  end
  print(("%d/%d Lua-Tests ok"):format(#tests - failed, #tests))
  os.exit(failed == 0 and 0 or 1)
elseif mode == "scan" then
  local H, ns = fresh()
  H.auctions = SAMPLE
  openAhAndScan(H, ns)
  H.writeSavedVariables(assert(arg[2], "Pfad fehlt"), "WAHP_DB", WAHP_DB)
elseif mode == "tooltip" then
  local H = fresh({ data = assert(arg[2], "Data.lua fehlt") })
  for _, l in ipairs(H.hoverItem(tonumber(arg[3]))) do print(l[1]) end
else
  error("unbekannter Modus " .. mode)
end
