local _, ns = ...

-- Fenster mit vier Listen (jetzt verkaufen, jetzt kaufen, vor einem Event investieren,
-- was du in den Taschen hast), Suche, Details mit Begründung und Wowhead-Link, und dem
-- Scan-Knopf. Die Listen rechnet das Addon selbst mit dem neuesten Scan. Nach einem Scan
-- über den Knopf lädt das Fenster nach kurzem Countdown neu, damit WoW die Daten
-- speichert und der Companion sie hochladen kann.
--
-- Bilder statt Text: Item-Icons und Münzen kommen aus dem Client, die Sicherheit
-- ist ein Balken. Die WoW-Schrift kann keine Emojis, deshalb keine im Fenster.

local W = 480
local LIST_TOP = -96 -- unter Tabs und Kategorie-Leiste
local ROWS, ROW_H = 8, 46
-- Details unter der Liste. Die Begründung hat einen festen Kasten zwischen Preiszeile
-- und Wowhead-Zeile: Was nicht reinpasst, endet mit "…" und steht ganz im Tooltip.
-- So überlappt nichts, egal wie lang der Text ist.
local DETAILS_TOP = LIST_TOP - 8 - ROWS * ROW_H -- Trennlinie unter der Liste
local WHY_TOP = DETAILS_TOP - 74 -- unter Icon (40) und Preiszeile
local WHY_HEIGHT = 86 -- 6 Zeilen: Event, "Verlangt von" und bis zu 4 Zeilen Begründung
local WHY_SPACING = 2
local LINK_BOTTOM, LINK_H = 42, 20 -- Wowhead-Zeile, direkt über Status und Scan-Knopf
local H = -WHY_TOP + WHY_HEIGHT + 6 + LINK_H + LINK_BOTTOM
local RELOAD_DELAY = 3
local QUESTION_MARK = 134400 -- INV_Misc_QuestionMark
local TABS = {
  { key = "sell", label = "Verkaufen", color = "ffff5544", width = 94 },
  { key = "buy", label = "Kaufen", color = "ff33dd55", width = 78 },
  { key = "invest", label = "Investieren", color = "ff5aa9ff", width = 100 },
  { key = "bags", label = "Taschen", color = "ffffd100", width = 82 },
}

local state = { tab = "sell", cat = "focus", query = "", selected = nil, list = {}, countdown = nil, reloadPending = false, progress = nil }
local f -- Hauptfenster, wird beim ersten Öffnen gebaut
local ui = { rows = {}, tabs = TABS }
ns.ui = ui
ns.uiState = state

-- Hilfen ----------------------------------------------------------------------

function ns.wowheadUrl(itemId)
  return "https://www.wowhead.com/forever/de/item=" .. itemId
end

local function itemIcon(itemId)
  local icon = C_Item and C_Item.GetItemIconByID and C_Item.GetItemIconByID(itemId)
  if not icon and GetItemIcon then icon = GetItemIcon(itemId) end
  return icon or QUESTION_MARK
end

local function qualityOf(itemId)
  local q = C_Item and C_Item.GetItemQualityByID and C_Item.GetItemQualityByID(itemId)
  if not q then
    local info = WAHP_DB and WAHP_DB.itemInfo and WAHP_DB.itemInfo[itemId]
    q = info and info.ql
  end
  return q or 1
end

local function qualityHex(q)
  local c = ITEM_QUALITY_COLORS and ITEM_QUALITY_COLORS[q]
  if c and c.hex then return c.hex end
  local qualityColor = (C_Item and C_Item.GetItemQualityColor) or GetItemQualityColor
  if qualityColor then
    local _, _, _, hex = qualityColor(q)
    if hex then return "|c" .. hex end
  end
  return "|cffffffff"
end

-- 75g 93s mit Münz-Icons, ab 1g ohne Kupfer, ab 100g ohne Silber
function ns.coins(copper)
  copper = math.floor((copper or 0) + 0.5)
  if copper >= 1000000 then
    copper = math.floor(copper / 10000) * 10000
  elseif copper >= 10000 then
    copper = math.floor(copper / 100) * 100
  end
  return ns.coinString(copper)
end

local function pct(x)
  return math.floor(math.abs(x or 0) * 100 + 0.5)
end

-- Großes Badge rechts: billig grün (-25 %), teuer rot (+38 %), Investieren blau (+21 %),
-- ohne Aktion grau der Abstand zum Normalpreis
function ns.changeText(r)
  local e = r.e
  local reason = ns.reasonOf(r)
  if reason == "dip" then return ("|cff33dd55-%d %%|r"):format(pct(r.vs)) end
  if reason == "spike" or reason == "thin" then return ("|cffff5544+%d %%|r"):format(pct(r.vs)) end
  if reason == "drop" then return ("|cffff5544KI -%d %%|r"):format(pct(e.ai.change)) end
  if reason == "peak" then return "|cffff5544Hoch|r" end
  if reason == "event" then return ("|cff5aa9ff+%d %%|r"):format(pct((e.target or e.normal) / e.normal - 1)) end
  if r.vs then return ("|cff888888%s%d %%|r"):format(r.vs >= 0 and "+" or "-", pct(r.vs)) end
  return ""
end

-- Zweite Zeile: Preis jetzt » wohin (Kaufen: Normalpreis, Investieren: Ziel), Gewinn pro
-- Stück, Frist, Anzahl in den Taschen
function ns.rowDetail(r, count)
  local e = r.e
  local parts = {}
  local reason = ns.reasonOf(r)
  local now = r.price and ns.coins(r.price) or "|cff888888nicht im AH|r"
  if reason == "dip" then
    parts[#parts + 1] = now .. "  |cff888888»|r  " .. ns.coins(e.normal)
  elseif reason == "event" or reason == "drop" then
    parts[#parts + 1] = now .. "  |cff888888»|r  " .. ns.coins(e.target or e.normal)
  else
    parts[#parts + 1] = now .. "  |cff888888sonst|r " .. ns.coins(e.normal)
  end
  local gain = ns.profitText(r)
  if gain ~= "" then parts[#parts + 1] = gain end
  if reason == "event" and e.ai and e.ai.buyBy then parts[#parts + 1] = "|cffaaaaaabis " .. ns.shortDate(e.ai.buyBy) .. "|r" end
  if reason == "thin" then parts[#parts + 1] = "|cffaaaaaakaum Angebot|r" end
  if count then parts[#parts + 1] = ("|cffffd100%dx|r"):format(count) end
  return table.concat(parts, "    ")
end

-- "[Verfügung]" / "[Kisten]": die Handwerks-Fraktion verlangt das Item (Feld uses in Data.lua)
function ns.usesTag(p)
  local uses = p.uses or ""
  local writ = string.find(uses, "Handwerksverfügung", 1, true) ~= nil or string.find(uses, "Craftsman's Writ", 1, true) ~= nil
  local crate = string.find(uses, "Abgefangene Kiste", 1, true) ~= nil or string.find(uses, "Waylaid Crate", 1, true) ~= nil
  if writ and crate then return "  |cffe0a25a[Verfügung, Kisten]|r" end
  if writ then return "  |cffe0a25a[Verfügung]|r" end
  if crate then return "  |cffe0a25a[Kisten]|r" end
  return ""
end

function ns.reload()
  if C_UI and C_UI.Reload then C_UI.Reload() else ReloadUI() end
end

-- Wie viele Zeilen in eine Höhe passen (Zeilenhöhe vom Client, sonst geschätzt)
local function linesThatFit(fs, height, spacing)
  local lineH = fs.GetLineHeight and fs:GetLineHeight()
  if not lineH or lineH <= 0 then
    local _, size = fs:GetFont()
    lineH = (size or 10) * 1.15
  end
  return math.max(1, math.floor((height + spacing) / (lineH + spacing)))
end

-- Abgeschnitten? Kann der Client das nicht sagen, lieber den Tooltip zeigen.
local function truncated(fs)
  if fs.IsTruncated then return fs:IsTruncated() and true or false end
  return true
end

-- Bausteine -------------------------------------------------------------------

local function confidenceBar(parent)
  local bar = {}
  for i = 1, 5 do
    local t = parent:CreateTexture(nil, "ARTWORK")
    t:SetSize(7, 7)
    t:SetColorTexture(1, 1, 1, 1)
    bar[i] = t
  end
  function bar:SetValue(conf)
    local n = math.max(1, math.min(5, math.floor((conf or 0) * 5 + 0.5)))
    for i = 1, 5 do
      if i <= n then self[i]:SetVertexColor(0.88, 0.64, 0.35, 1) else self[i]:SetVertexColor(0.3, 0.3, 0.33, 1) end
    end
  end
  function bar:SetPoint(...)
    self[1]:SetPoint(...)
    for i = 2, 5 do self[i]:SetPoint("LEFT", self[i - 1], "RIGHT", 2, 0) end
  end
  return bar
end

local function selected()
  local id = state.selected
  local e = id and ns.entry(id)
  if not e then return nil end
  local r = ns.evaluate(id, e, ns.freshScan())
  local count = ns.itemCount(id)
  r.count = count > 0 and count or nil
  return r
end

local function fillRow(row, r)
  local e = r.e
  row.itemId = r.itemId
  row.icon:SetTexture(itemIcon(r.itemId))
  row.name:SetText(qualityHex(qualityOf(r.itemId)) .. (e.name or ("Item " .. r.itemId)) .. "|r" .. ns.usesTag(e) .. (e.ai and e.ai.src == "ai" and "  |cff777777KI|r" or ""))
  row.badge:SetText(ns.changeText(r))
  row.sub:SetText(ns.rowDetail(r, r.count))
  row.conf:SetValue(e.conf)
  if row.selected then
    if state.selected == r.itemId then row.selected:Show() else row.selected:Hide() end
  end
end

local function emptyText()
  if not WAHP_DATA or not WAHP_DATA.items then return "Noch keine Daten geladen. Läuft der Companion?" end
  if WAHP_DATA.version ~= 2 then return "Data.lua ist veraltet. Companion neu starten, dann /reload." end
  if state.query ~= "" then return "Nichts gefunden für \"" .. state.query .. "\"." end
  if state.tab == "bags" then return "Nichts davon in deinen Taschen oder auf der Bank." end
  if state.cat ~= "all" then return "Gerade nichts in dieser Kategorie. Probier \"Alle\"." end
  if state.tab == "invest" then return "Gerade nichts, wofür sich Vorkaufen lohnt." end
  return "Gerade nichts mit genug Gewinn."
end

-- Aktualisieren -----------------------------------------------------------------

function ui.updateFooter()
  if not f then return end
  local parts = {}
  local data = WAHP_DATA
  if data and data.generatedAt then
    local age = ns.dataAgeHours() or 0
    local text = "Daten " .. date("%d.%m. %H:%M", data.generatedAt)
    parts[#parts + 1] = age > ns.STALE_HOURS and ("|cffff6666" .. text .. "|r") or text
  else
    parts[#parts + 1] = "|cffff6666Keine Daten geladen|r"
  end
  local scans = WAHP_DB and WAHP_DB.scans or {}
  local last = scans[#scans]
  if last then parts[#parts + 1] = "Scan " .. date("%d.%m. %H:%M", last.scannedAt) end
  ui.status:SetText(table.concat(parts, "  ·  "))

  local b = ui.scanButton
  if state.countdown then
    b:Enable()
    b:SetText(("Abbrechen (Reload in %d)"):format(state.countdown))
  elseif state.reloadPending then
    b:Enable()
    b:SetText("Jetzt neu laden")
  elseif ns.isScanning() then
    b:Disable()
    b:SetText(state.progress and ("Scanne … %d %%"):format(state.progress) or "Scanne …")
  elseif not ns.isAhOpen() then
    b:Disable()
    b:SetText("Scan am Auktionshaus")
  else
    local wait = ns.cooldownLeft()
    if wait > 0 then
      b:Disable()
      b:SetText(("Scan in %d Min."):format(math.ceil(wait / 60)))
    else
      b:Enable()
      b:SetText("AH scannen")
    end
  end
end

function ui.updateDetails()
  if not f then return end
  local d = ui.details
  local r = selected()
  local parts = { "icon", "name", "change", "prices", "why", "whyHover", "link", "linkLabel" }
  if not r then
    d.hint:Show()
    for _, k in ipairs(parts) do d[k]:Hide() end
    d.conf:SetValue(0)
    for i = 1, 5 do d.conf[i]:Hide() end
    d.full = nil
    return
  end
  local e = r.e
  d.hint:Hide()
  for _, k in ipairs(parts) do d[k]:Show() end
  for i = 1, 5 do d.conf[i]:Show() end
  d.icon:SetTexture(itemIcon(r.itemId))
  d.name:SetText(qualityHex(qualityOf(r.itemId)) .. (e.name or ("Item " .. r.itemId)) .. "|r")
  d.change:SetText(ns.colored(r.action or "watch") .. "   " .. ns.changeText(r) .. ("   |cffaaaaaa%d %% sicher|r"):format(math.floor((e.conf or 0) * 100 + 0.5)))
  d.prices:SetText(ns.rowDetail(r, r.count))
  -- Kurzes zuerst (Schwellen, Prognose, "Verlangt von"), die Begründung zuletzt:
  -- Wird etwas abgeschnitten, dann nur deren Ende.
  d.full = {}
  local limits = ns.thresholdText(e)
  if limits ~= "" then d.full[#d.full + 1] = { limits, 1, 0.82, 0, "|cffffd100" } end
  if e.ai and e.ai.event then d.full[#d.full + 1] = { (e.ai.src == "ai" and "KI: " or "Prognose: ") .. e.ai.event, 0.75, 0.75, 0.75, "|cffbfbfbf" } end
  if e.uses then d.full[#d.full + 1] = { "Verlangt von: " .. e.uses, 0.88, 0.64, 0.35, "|cffe0a25a" } end
  d.full[#d.full + 1] = { ns.explain(r), 1, 1, 1 }
  local lines = {}
  for i, l in ipairs(d.full) do lines[i] = l[5] and (l[5] .. l[1] .. "|r") or l[1] end
  d.why:SetText(table.concat(lines, "\n"))
  d.conf:SetValue(e.conf)
  d.link:SetText(ns.wowheadUrl(r.itemId))
  d.link:SetCursorPosition(0)
end

-- Nur die Zeilen neu füllen (beim Blättern), die Liste bleibt
function ui.redraw()
  if not f or not f:IsShown() then return end
  FauxScrollFrame_Update(ui.scroll, #state.list, ROWS, ROW_H)
  local offset = FauxScrollFrame_GetOffset(ui.scroll)
  for i, row in ipairs(ui.rows) do
    local r = state.list[offset + i]
    if r then
      fillRow(row, r)
      row:Show()
    else
      row.itemId = nil
      row:Hide()
    end
  end
end

-- Listen neu rechnen (neue Daten, anderer Tab, Suche, Kategorie) und alles neu zeichnen
function ui.refresh()
  if not f or not f:IsShown() then return end
  local cats = ns.categoryFilter(state.cat)
  state.list = ns.collect(state.tab, state.query, cats)
  for _, t in ipairs(TABS) do
    local n = t.key == state.tab and #state.list or #ns.collect(t.key, state.query, cats)
    t.button:SetText(("|c%s%s|r  %d"):format(t.color, t.label, n))
    if t.key == state.tab then t.button:LockHighlight() else t.button:UnlockHighlight() end
  end
  for key, b in pairs(ui.catButtons) do
    if key == state.cat then b:LockHighlight() else b:UnlockHighlight() end
  end
  ui.redraw()
  ui.empty:SetText(#state.list == 0 and emptyText() or "")
  ui.updateDetails()
  ui.updateFooter()
end

function ui.setTab(key)
  state.tab = key
  if ui.scroll then FauxScrollFrame_OnVerticalScroll(ui.scroll, 0, ROW_H, ui.refresh) end
  ui.refresh()
end

function ui.setCategory(key)
  state.cat = key
  WAHP_DB.settings.category = key
  ui.setTab(state.tab)
end

function ui.select(itemId)
  state.selected = itemId
  ui.refresh()
end

-- Aufbau ------------------------------------------------------------------------

local function build()
  f = CreateFrame("Frame", "WAHPFrame", UIParent, BackdropTemplateMixin and "BackdropTemplate" or nil)
  ui.frame = f
  f:SetSize(W, H)
  f:SetFrameStrata("HIGH")
  f:SetClampedToScreen(true)
  f:SetMovable(true)
  f:EnableMouse(true)
  f:RegisterForDrag("LeftButton")
  f:SetScript("OnDragStart", function(self) self:StartMoving() end)
  f:SetScript("OnDragStop", function(self)
    self:StopMovingOrSizing()
    local point, _, relPoint, x, y = self:GetPoint()
    WAHP_DB.settings.point = { point, relPoint, x, y }
  end)
  if f.SetBackdrop then
    f:SetBackdrop({
      bgFile = "Interface\\Buttons\\WHITE8x8",
      edgeFile = "Interface\\Tooltips\\UI-Tooltip-Border",
      edgeSize = 14,
      insets = { left = 3, right = 3, top = 3, bottom = 3 },
    })
    f:SetBackdropColor(0.05, 0.06, 0.08, 0.96)
    f:SetBackdropBorderColor(0.35, 0.35, 0.4, 1)
  end
  tinsert(UISpecialFrames, "WAHPFrame") -- ESC schließt
  f:Hide()

  local title = f:CreateFontString(nil, "OVERLAY", "GameFontNormalLarge")
  title:SetPoint("TOPLEFT", 14, -12)
  title:SetText("AH-Prognose")
  ui.realm = f:CreateFontString(nil, "OVERLAY", "GameFontDisableSmall")
  ui.realm:SetPoint("LEFT", title, "RIGHT", 8, -1)
  local close = CreateFrame("Button", nil, f, "UIPanelCloseButton")
  close:SetPoint("TOPRIGHT", -2, -2)

  -- Tabs
  local prev
  for _, t in ipairs(TABS) do
    local b = CreateFrame("Button", nil, f, "UIPanelButtonTemplate")
    b:SetSize(t.width, 24)
    if prev then b:SetPoint("LEFT", prev, "RIGHT", 4, 0) else b:SetPoint("TOPLEFT", 12, -38) end
    b:SetScript("OnClick", function() ui.setTab(t.key) end)
    t.button = b
    prev = b
  end

  -- Suche
  local search = CreateFrame("EditBox", nil, f, "InputBoxTemplate")
  search:SetSize(72, 20)
  search:SetPoint("LEFT", prev, "RIGHT", 12, 0)
  search:SetAutoFocus(false)
  local placeholder = search:CreateFontString(nil, "OVERLAY", "GameFontDisableSmall")
  placeholder:SetPoint("LEFT", 2, 0)
  placeholder:SetText("Suchen …")
  search:SetScript("OnTextChanged", function(self)
    state.query = self:GetText() or ""
    if state.query == "" then placeholder:Show() else placeholder:Hide() end
    ui.setTab(state.tab)
  end)
  search:SetScript("OnEscapePressed", function(self) self:ClearFocus() end)
  search:SetScript("OnEnterPressed", function(self) self:ClearFocus() end)
  ui.search = search

  -- Kategorie-Leiste: Fokus (Waren + Fraktion), einzelne Kategorien, Alle
  local prevCat
  ui.catButtons = {}
  for _, c in ipairs(ns.CATEGORY_FILTERS) do
    local b = CreateFrame("Button", nil, f, "UIPanelButtonTemplate")
    b:SetSize(72, 20)
    if prevCat then b:SetPoint("LEFT", prevCat, "RIGHT", 3, 0) else b:SetPoint("TOPLEFT", 12, -66) end
    b:SetText(c.label)
    b:SetScript("OnClick", function() ui.setCategory(c.key) end)
    ui.catButtons[c.key] = b
    prevCat = b
  end

  -- Liste
  local scroll = CreateFrame("ScrollFrame", "WAHPScroll", f, "FauxScrollFrameTemplate")
  scroll:SetPoint("TOPLEFT", 10, LIST_TOP)
  scroll:SetSize(W - 40, ROWS * ROW_H)
  scroll:SetScript("OnVerticalScroll", function(self, offset)
    FauxScrollFrame_OnVerticalScroll(self, offset, ROW_H, ui.redraw)
  end)
  ui.scroll = scroll

  for i = 1, ROWS do
    local row = CreateFrame("Button", nil, f)
    row:SetSize(W - 44, ROW_H - 4)
    row:SetPoint("TOPLEFT", scroll, "TOPLEFT", 0, -(i - 1) * ROW_H)
    row:RegisterForClicks("LeftButtonUp")
    local bg = row:CreateTexture(nil, "BACKGROUND")
    bg:SetAllPoints()
    bg:SetColorTexture(1, 1, 1, i % 2 == 0 and 0.03 or 0.06)
    row:SetHighlightTexture("Interface\\QuestFrame\\UI-QuestTitleHighlight", "ADD")
    row.selected = row:CreateTexture(nil, "BORDER")
    row.selected:SetAllPoints()
    row.selected:SetColorTexture(0.88, 0.64, 0.35, 0.18)
    row.selected:Hide()
    row.icon = row:CreateTexture(nil, "ARTWORK")
    row.icon:SetSize(36, 36)
    row.icon:SetPoint("LEFT", 4, 0)
    row.name = row:CreateFontString(nil, "OVERLAY", "GameFontNormal")
    row.name:SetPoint("TOPLEFT", row.icon, "TOPRIGHT", 8, -2)
    row.name:SetPoint("RIGHT", row, "RIGHT", -86, 0)
    row.name:SetJustifyH("LEFT")
    row.name:SetWordWrap(false)
    row.sub = row:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
    row.sub:SetPoint("BOTTOMLEFT", row.icon, "BOTTOMRIGHT", 8, 2)
    row.sub:SetJustifyH("LEFT")
    row.badge = row:CreateFontString(nil, "OVERLAY", "GameFontNormalLarge")
    row.badge:SetPoint("TOPRIGHT", -8, -5)
    row.conf = confidenceBar(row)
    row.conf:SetPoint("BOTTOMRIGHT", row, "BOTTOMRIGHT", -46, 7)
    row:SetScript("OnEnter", function(self)
      if not self.itemId then return end
      GameTooltip:SetOwner(self, "ANCHOR_RIGHT")
      GameTooltip:SetItemByID(self.itemId) -- unser Tooltip-Hook hängt die Prognose an
      GameTooltip:Show()
    end)
    row:SetScript("OnLeave", function() GameTooltip:Hide() end)
    row:SetScript("OnClick", function(self)
      if not self.itemId then return end
      if IsShiftKeyDown() and ChatEdit_InsertLink then
        local _, link = ns.getItemInfo(self.itemId)
        if link then ChatEdit_InsertLink(link) return end
      end
      ui.select(self.itemId)
    end)
    row:EnableMouseWheel(true)
    row:SetScript("OnMouseWheel", function(_, delta)
      local bar = _G["WAHPScrollScrollBar"]
      if bar then bar:SetValue(bar:GetValue() - delta * ROW_H * 3) end
    end)
    ui.rows[i] = row
  end
  ui.empty = f:CreateFontString(nil, "OVERLAY", "GameFontDisable")
  ui.empty:SetPoint("TOP", scroll, "TOP", 0, -40)

  -- Details
  local d = {}
  ui.details = d
  local line = f:CreateTexture(nil, "ARTWORK")
  line:SetColorTexture(1, 1, 1, 0.08)
  line:SetPoint("TOPLEFT", 12, DETAILS_TOP)
  line:SetSize(W - 24, 1)
  d.hint = f:CreateFontString(nil, "OVERLAY", "GameFontDisable")
  d.hint:SetPoint("TOPLEFT", 16, DETAILS_TOP - 14)
  d.hint:SetWidth(W - 32)
  d.hint:SetJustifyH("LEFT")
  d.hint:SetText("Klick auf ein Item für Begründung und Wowhead-Link.\nShift-Klick verlinkt es im Chat, Mausrad blättert.")
  d.icon = f:CreateTexture(nil, "ARTWORK")
  d.icon:SetSize(40, 40)
  d.icon:SetPoint("TOPLEFT", 14, DETAILS_TOP - 10)
  d.name = f:CreateFontString(nil, "OVERLAY", "GameFontNormalLarge")
  d.name:SetPoint("TOPLEFT", d.icon, "TOPRIGHT", 10, -1)
  d.name:SetPoint("RIGHT", f, "RIGHT", -14, 0)
  d.name:SetJustifyH("LEFT")
  d.change = f:CreateFontString(nil, "OVERLAY", "GameFontHighlight")
  d.change:SetPoint("BOTTOMLEFT", d.icon, "BOTTOMRIGHT", 10, 1)
  d.conf = confidenceBar(f)
  d.conf:SetPoint("TOPRIGHT", f, "TOPRIGHT", -54, DETAILS_TOP - 40)
  d.prices = f:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  d.prices:SetPoint("TOPLEFT", d.icon, "BOTTOMLEFT", 0, -8)
  -- Begründung: fester Kasten, oben bündig, endet über der Wowhead-Zeile
  d.why = f:CreateFontString(nil, "OVERLAY", "GameFontHighlightSmall")
  d.why:SetPoint("TOPLEFT", f, "TOPLEFT", 14, WHY_TOP)
  d.why:SetPoint("BOTTOMRIGHT", f, "TOPRIGHT", -14, WHY_TOP - WHY_HEIGHT)
  d.why:SetJustifyH("LEFT")
  d.why:SetJustifyV("TOP")
  d.why:SetSpacing(WHY_SPACING)
  if d.why.SetMaxLines then d.why:SetMaxLines(linesThatFit(d.why, WHY_HEIGHT, WHY_SPACING)) end
  -- Abgeschnitten? Dann steht beim Drüberfahren alles im Tooltip
  d.whyHover = CreateFrame("Frame", nil, f)
  d.whyHover:SetAllPoints(d.why)
  if d.whyHover.SetMouseMotionEnabled and d.whyHover.SetMouseClickEnabled then
    d.whyHover:SetMouseMotionEnabled(true)
    d.whyHover:SetMouseClickEnabled(false) -- Fenster lässt sich hier weiter ziehen
  else
    d.whyHover:EnableMouse(true)
  end
  d.whyHover:SetScript("OnEnter", function(self)
    if not d.full or not truncated(d.why) then return end
    GameTooltip:SetOwner(self, "ANCHOR_TOP")
    for _, l in ipairs(d.full) do GameTooltip:AddLine(l[1], l[2], l[3], l[4], true) end
    GameTooltip:Show()
  end)
  d.whyHover:SetScript("OnLeave", function() GameTooltip:Hide() end)
  d.linkLabel = f:CreateFontString(nil, "OVERLAY", "GameFontDisableSmall")
  d.linkLabel:SetPoint("LEFT", f, "BOTTOMLEFT", 16, LINK_BOTTOM + LINK_H / 2)
  d.linkLabel:SetText("Wowhead")
  d.link = CreateFrame("EditBox", nil, f, "InputBoxTemplate")
  d.link:SetSize(W - 100, LINK_H)
  d.link:SetPoint("LEFT", d.linkLabel, "RIGHT", 10, 0)
  d.link:SetAutoFocus(false)
  d.link:SetScript("OnEditFocusGained", function(self) self:HighlightText() end)
  d.link:SetScript("OnTextChanged", function(self, userInput)
    -- nur zum Kopieren (Strg+C), nicht zum Bearbeiten
    local r = selected()
    if userInput and r then self:SetText(ns.wowheadUrl(r.itemId)) self:HighlightText() end
  end)
  d.link:SetScript("OnEscapePressed", function(self) self:ClearFocus() end)

  -- Fußzeile mit Status und Scan-Knopf
  ui.status = f:CreateFontString(nil, "OVERLAY", "GameFontDisableSmall")
  ui.status:SetPoint("BOTTOMLEFT", 16, 18)
  local scanButton = CreateFrame("Button", nil, f, "UIPanelButtonTemplate")
  scanButton:SetSize(190, 26)
  scanButton:SetPoint("BOTTOMRIGHT", -12, 12)
  scanButton:SetScript("OnClick", function()
    if state.countdown then
      state.countdown = nil -- abgebrochen, Reload später per Knopf
      state.reloadPending = true
    elseif state.reloadPending then
      ns.reload()
      return
    elseif ns.startScan({ fromWindow = true }) then
      state.progress = 0
    end
    ui.updateFooter()
  end)
  ui.scanButton = scanButton

  f:SetScript("OnShow", function() ui.refresh() end)
  f:RegisterEvent("BAG_UPDATE_DELAYED")
  f:SetScript("OnEvent", function()
    if state.tab == "bags" then ui.refresh() end
  end)
  local elapsed = 0
  f:SetScript("OnUpdate", function(_, dt)
    elapsed = elapsed + dt
    if elapsed >= 5 then
      elapsed = 0
      ui.updateFooter() -- Cooldown runterzählen
    end
  end)
end

local function place()
  f:ClearAllPoints()
  local saved = WAHP_DB.settings.point
  local ah = (AuctionHouseFrame and AuctionHouseFrame:IsShown() and AuctionHouseFrame) or (AuctionFrame and AuctionFrame:IsShown() and AuctionFrame)
  if saved then
    f:SetPoint(saved[1], UIParent, saved[2], saved[3], saved[4])
  elseif ah then
    f:SetPoint("TOPLEFT", ah, "TOPRIGHT", 12, 0)
  else
    f:SetPoint("CENTER")
  end
end

function ns.showWindow()
  if not f then build() end
  for _, c in ipairs(ns.CATEGORY_FILTERS) do
    if c.key == WAHP_DB.settings.category then state.cat = c.key end -- zuletzt gewählte Kategorie
  end
  place()
  ui.realm:SetText(WAHP_DATA and WAHP_DATA.realm or "")
  f:Show()
  ui.refresh()
end

function ns.toggleWindow()
  if f and f:IsShown() then f:Hide() else ns.showWindow() end
end

local function startCountdown()
  state.countdown = RELOAD_DELAY
  local function step()
    if not state.countdown then return end -- abgebrochen
    state.countdown = state.countdown - 1
    if state.countdown <= 0 then
      state.countdown = nil
      ns.reload()
      return
    end
    ui.updateFooter()
    C_Timer.After(1, step)
  end
  C_Timer.After(1, step)
end

ns.on(function(event, a, b)
  if event == "ah" then
    if a and WAHP_DB and WAHP_DB.settings and WAHP_DB.settings.autoOpen ~= false then ns.showWindow() end
    ui.updateFooter()
  elseif event == "scan-start" then
    state.progress = 0
    ui.updateFooter()
  elseif event == "scan-progress" then
    state.progress = math.floor(a / math.max(1, b) * 100)
    ui.updateFooter()
  elseif event == "scan-done" then
    state.progress = nil
    -- Nur nach einem Scan über den Knopf automatisch neu laden, nach /wahp scan nicht
    if ns.scanStartedFromWindow() then startCountdown() end
    ui.updateFooter()
  elseif event == "scan-abort" then
    state.progress = nil
    ui.updateFooter()
  end
end)
