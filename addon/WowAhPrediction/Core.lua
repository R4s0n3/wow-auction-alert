local ADDON, ns = ...

ns.MAX_SCANS = 5
ns.STALE_HOURS = 24

ns.ACTION = {
  sell = { label = "VERKAUFEN", color = "ffff5544" },
  buy = { label = "KAUFEN", color = "ff33dd55" },
  invest = { label = "INVESTIEREN", color = "ff5aa9ff" },
  watch = { label = "NORMAL", color = "ffaaaaaa" },
}

-- Wie auf dem Server (src/engine/market.ts): Verkaufen rechnet höchstens mit dem
-- Doppelten vom Normalpreis, bei dünnem Angebot (unter 25 % der üblichen Menge) mit 1,5.
local SALE_CAP, THIN_SALE_CAP, THIN = 2, 1.5, 0.25

function ns.print(msg)
  DEFAULT_CHAT_FRAME:AddMessage("|cff9333eaAH-Prognose|r: " .. msg)
end

-- Neuere Clients (auch Forever) haben manche Funktionen nur noch in C_Item & Co.
-- Erst beim Aufruf nachschlagen, dann klappt beides.
function ns.getItemInfo(itemId)
  local fn = (C_Item and C_Item.GetItemInfo) or GetItemInfo
  if fn then return fn(itemId) end
end

function ns.coinString(copper)
  if GetCoinTextureString then return GetCoinTextureString(copper) end
  if C_CurrencyInfo and C_CurrencyInfo.GetCoinTextureString then return C_CurrencyInfo.GetCoinTextureString(copper) end
  local c = math.floor(copper or 0)
  return ("%dg %ds %dc"):format(math.floor(c / 10000), math.floor(c % 10000 / 100), c % 100)
end

-- Ansichten wie auf dem Server (Felder cat und uses in Data.lua). Fokus = Handwerkswaren und
-- Ausrüstung, die eine Verfügung verlangt. Verfügungen und Kisten selbst nur unter Fraktion.
ns.CATEGORY_FILTERS = {
  { key = "focus", label = "Fokus", test = function(p) return p.cat == "trade" or (p.cat == "gear" and p.uses ~= nil) end },
  { key = "trade", label = "Waren", test = function(p) return p.cat == "trade" end },
  { key = "faction", label = "Fraktion", test = function(p) return p.cat == "faction" or p.uses ~= nil end },
  { key = "consumable", label = "Verbrauch", test = function(p) return p.cat == "consumable" end },
  { key = "recipe", label = "Rezepte", test = function(p) return p.cat == "recipe" end },
  { key = "all", label = "Alle" },
}

-- Filterfunktion zur Ansicht, nil = alles
function ns.categoryFilter(key)
  for _, c in ipairs(ns.CATEGORY_FILTERS) do
    if c.key == key then return c.test end
  end
end

-- "2026-12-05" -> "05.12."
function ns.shortDate(iso)
  local _, m, d = string.match(iso or "", "^(%d+)-(%d+)-(%d+)$")
  if not d then return iso or "?" end
  return d .. "." .. m .. "."
end

function ns.pct(x)
  local p = math.floor((x or 0) * 100 + 0.5)
  return (p >= 0 and "+" or "") .. p .. " %"
end

-- Eintrag aus Data.lua: Normalpreis, Schwellen (buy = Kaufen bis, sell = Verkaufen ab,
-- invest = Investieren bis), Prognose (ai), Kategorie
function ns.entry(itemId)
  local data = WAHP_DATA
  local e = data and data.version == 2 and data.items and data.items[itemId]
  return e and e.normal and e or nil
end

function ns.dataAgeHours(now)
  local data = WAHP_DATA
  if not data or not data.generatedAt then return nil end
  return ((now or time()) - data.generatedAt) / 3600
end

local function colored(action)
  local a = ns.ACTION[action] or ns.ACTION.watch
  return ("|c%s%s|r"):format(a.color, a.label)
end
ns.colored = colored

function ns.itemCount(itemId)
  if C_Item and C_Item.GetItemCount then return C_Item.GetItemCount(itemId, true) or 0 end
  if GetItemCount then return GetItemCount(itemId, true) or 0 end
  return 0
end

-- Der eigene, neueste Scan, wenn er frischer ist als die Preise in Data.lua. Dann zählen
-- seine Preise: So stimmen die Listen sofort nach dem Scannen, ohne auf den Server zu warten.
function ns.freshScan()
  local scans = WAHP_DB and WAHP_DB.scans
  local last = scans and scans[#scans]
  local data = WAHP_DATA
  if last and last.items and data and (last.scannedAt or 0) > (data.scannedAt or 0) then return last end
end

-- Bewertet ein Item jetzt: Preis (aus dem frischen Scan oder Data.lua), Aktion, Gewinn pro
-- Stück, Abstand zum Normalpreis. scan = ns.freshScan() (einmal holen, nicht pro Item).
function ns.evaluate(itemId, e, scan)
  local r = { itemId = itemId, e = e, fresh = scan ~= nil }
  local qty
  if scan then
    local it = scan.items[itemId]
    if it then r.price, qty = it.mkt or it.min, it.q end
  else
    r.price, qty = e.now, e.qty
  end
  if not r.price or not e.normal or e.normal <= 0 then return r end
  local keep = 1 - ((WAHP_DATA and WAHP_DATA.ahCut) or 0.05)
  r.thin = (e.usualQty or 0) > 0 and (qty or 0) < THIN * e.usualQty
  local sale = math.min(r.price, e.normal * (r.thin and THIN_SALE_CAP or SALE_CAP))
  r.sale = sale
  if e.sell and sale >= e.sell then
    r.action, r.profit = "sell", (sale - e.normal) * keep
  elseif e.buy and r.price <= e.buy then
    r.action, r.profit = "buy", e.normal * keep - r.price
  elseif e.invest and r.price <= e.invest then
    r.action, r.profit = "invest", (e.target or e.normal) * keep - r.price
  end
  r.vs = r.price / e.normal - 1
  return r
end

-- Gold pro Stück, gewichtet mit der Sicherheit: so wird sortiert
local function worth(r)
  return math.max(0, r.profit or 0) * (r.e.conf or 0.5)
end
ns.worth = worth

local BAG_ORDER = { sell = 1, buy = 2, invest = 3 }

-- Listen fürs Fenster und /wahp list. tab: "sell", "buy", "invest" oder "bags" (was du
-- besitzt), query: Teil des Namens, filter: Funktion aus ns.categoryFilter (nil = alle).
-- Ergebnis: Bewertungen (ns.evaluate) mit count bei "bags", Wertvollstes zuerst.
function ns.collect(tab, query, filter)
  local data = WAHP_DATA
  local out = {}
  if not data or data.version ~= 2 or not data.items then return out end -- alte Data.lua: erst nach dem Companion-Update
  query = query and query ~= "" and string.lower(query) or nil
  local scan = ns.freshScan()
  for itemId, e in pairs(data.items) do
    if (not filter or filter(e)) and (not query or string.find(string.lower(e.name or ""), query, 1, true)) then
      if tab == "bags" then
        local count = ns.itemCount(itemId)
        if count > 0 then
          local r = ns.evaluate(itemId, e, scan)
          r.count = count
          out[#out + 1] = r
        end
      else
        local r = ns.evaluate(itemId, e, scan)
        if r.action == tab then out[#out + 1] = r end
      end
    end
  end
  table.sort(out, function(a, b)
    if tab == "bags" then
      local oa, ob = BAG_ORDER[a.action] or 9, BAG_ORDER[b.action] or 9
      if oa ~= ob then return oa < ob end
      local va, vb = (a.price or 0) * a.count, (b.price or 0) * b.count
      if va ~= vb then return va > vb end
      return a.itemId < b.itemId
    end
    local wa, wb = worth(a), worth(b)
    if wa ~= wb then return wa > wb end
    return a.itemId < b.itemId
  end)
  return out
end

function ns.printList()
  local data = WAHP_DATA
  if not data or not data.items then
    ns.print("Noch keine Daten. Läuft der Companion?")
    return
  end
  local shown = 0
  for _, tab in ipairs({ "sell", "buy", "invest" }) do
    local list = ns.collect(tab, nil, ns.categoryFilter("focus"))
    if #list > 0 then
      ns.print(("%s: %d im Fokus"):format(colored(tab), #list))
      for i = 1, math.min(5, #list) do
        local r = list[i]
        local link = select(2, ns.getItemInfo(r.itemId))
        ns.print(("  %s  %s, %s"):format(link or r.e.name or ("Item " .. r.itemId), ns.coinString(math.floor(r.price + 0.5)), ns.profitText(r)))
        shown = shown + 1
      end
    end
  end
  if shown == 0 then ns.print("Gerade nichts zu tun: keine Kauf- oder Verkaufssignale im Fokus.") end
end

-- "+7g 20s/Stk" (Gewinn pro Stück nach AH-Gebühr)
function ns.profitText(r)
  if not r.profit or r.profit <= 0 then return "" end
  return "+" .. ns.coinString(math.floor(r.profit + 0.5)) .. "/Stk"
end

function ns.printStatus()
  local age = ns.dataAgeHours()
  if age then
    ns.print(("Daten für %s, %.1f h alt."):format(WAHP_DATA.realm or "?", age))
  else
    ns.print("Keine Daten geladen.")
  end
  local scans = WAHP_DB and WAHP_DB.scans or {}
  local last = scans[#scans]
  if last then
    ns.print(("%d Scan(s) gespeichert, letzter: %s, %d Items."):format(#scans, date("%d.%m. %H:%M", last.scannedAt), last.itemCount or 0))
  else
    ns.print("Noch kein AH-Scan gespeichert. Am Auktionator: /wahp scan")
  end
end

local function help()
  ns.print("Befehle:")
  ns.print("  /wahp         Fenster: Verkaufen, Kaufen, Investieren, Taschen, Scan-Knopf")
  ns.print("  /wahp scan    AH komplett scannen (Auktionshaus muss offen sein)")
  ns.print("  /wahp list    Was sich jetzt lohnt, im Chat")
  ns.print("  /wahp status  Alter der Daten und letzter Scan")
  ns.print("  /wahp auto    Fenster am Auktionshaus automatisch öffnen an/aus")
end

SLASH_WAHP1 = "/wahp"
SlashCmdList.WAHP = function(msg)
  local cmd = string.lower(string.match(msg or "", "^%s*(.-)%s*$"))
  if cmd == "" and ns.toggleWindow then
    ns.toggleWindow()
  elseif cmd == "scan" then
    ns.startScan()
  elseif cmd == "list" then
    ns.printList()
  elseif cmd == "status" then
    ns.printStatus()
  elseif cmd == "auto" then
    WAHP_DB.settings.autoOpen = WAHP_DB.settings.autoOpen == false
    ns.print("Fenster am Auktionshaus automatisch öffnen: " .. (WAHP_DB.settings.autoOpen and "an" or "aus"))
  else
    help()
  end
end

local frame = CreateFrame("Frame")
frame:RegisterEvent("ADDON_LOADED")
frame:SetScript("OnEvent", function(self, _, name)
  if name ~= ADDON then return end
  WAHP_DB = WAHP_DB or {}
  WAHP_DB.version = 1
  WAHP_DB.scans = WAHP_DB.scans or {}
  WAHP_DB.itemInfo = WAHP_DB.itemInfo or {}
  WAHP_DB.settings = WAHP_DB.settings or {}
  self:UnregisterEvent("ADDON_LOADED")
end)
