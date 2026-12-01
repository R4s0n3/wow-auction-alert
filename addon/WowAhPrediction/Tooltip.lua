local _, ns = ...

local GRAY = { 0.6, 0.6, 0.6 }
local LIGHT = { 0.85, 0.85, 0.85 }

local function coins(copper)
  return ns.coinString(math.floor((copper or 0) + 0.5))
end

-- Prozent ohne Vorzeichen-Salat: 0.38 -> "38 %"
local function off(x)
  return math.floor(math.abs(x or 0) * 100 + 0.5) .. " %"
end

-- Warum die Aktion, wie auf dem Server: dip = billig, spike = teuer, thin = kaum Angebot,
-- drop = Prognose erwartet Verfall, peak = Event läuft, event = vor dem Event investieren
function ns.reasonOf(r)
  local e = r.e
  if r.action == "buy" then return "dip" end
  if r.action == "invest" then return "event" end
  if r.action ~= "sell" then return nil end
  local margin = (WAHP_DATA and WAHP_DATA.margin) or 0.2
  if r.sale >= e.normal * (1 + margin) then return r.thin and "thin" or "spike" end
  if e.ai and (e.ai.change or 0) < 0 then return "drop" end
  return "peak"
end

-- "Kaufen bis 1g 40s · Verkaufen ab 2g 10s", ohne Kaufen, wenn es gerade keins gibt
function ns.thresholdText(e)
  local parts = {}
  if e.buy then parts[#parts + 1] = "Kaufen bis " .. coins(e.buy) end
  if e.invest and not e.buy then parts[#parts + 1] = "Investieren bis " .. coins(e.invest) end
  if e.sell then parts[#parts + 1] = "Verkaufen ab " .. coins(e.sell) end
  return table.concat(parts, " · ")
end

-- Ein, zwei Sätze, warum. Bei Prognosen deren Begründung, sonst aus den Preisen.
function ns.explain(r)
  local e = r.e
  local why = e.ai and e.ai.why or ""
  local reason = ns.reasonOf(r)
  local profit = coins(r.profit)
  if reason == "dip" then
    return ("%s unter dem Normalpreis. Zum Normalpreis wieder eingestellt bleiben nach AH-Gebühr %s pro Stück."):format(off(r.vs), profit)
  elseif reason == "spike" then
    return ("%s über dem Normalpreis. Jetzt verkaufen bringt %s pro Stück mehr als sonst."):format(off(r.vs), profit)
  elseif reason == "thin" then
    return "Kaum Angebot im AH. Teurer einstellen als sonst, aber nicht zu den Mondpreisen der letzten Auktionen."
  elseif reason == "drop" then
    return ("KI erwartet -%s. %s"):format(off(e.ai.change), why)
  elseif reason == "peak" then
    return "Das Event läuft, der Preis ist nahe am erwarteten Hoch. " .. why
  elseif reason == "event" then
    return ("%s Kauf jetzt bringt am Ziel nach AH-Gebühr %s pro Stück."):format(why, profit)
  end
  if e.noBuy == "falling" then return ("Fällt seit Tagen (-%s), deshalb kein Kaufsignal."):format(off(e.trend)) end
  if not r.price then return "Gerade nicht im AH." end
  return "Liegt im normalen Bereich."
end

-- Erste Zeile: Aktion und das Wichtigste dazu
local function headline(r)
  local e = r.e
  local reason = ns.reasonOf(r)
  local gain = ns.profitText(r)
  gain = gain ~= "" and (" · " .. gain) or ""
  if reason == "dip" then return ("%s  %s unter normal%s"):format(ns.colored("buy"), off(r.vs), gain) end
  if reason == "spike" then return ("%s  %s über normal%s"):format(ns.colored("sell"), off(r.vs), gain) end
  if reason == "thin" then return ("%s  kaum Angebot%s"):format(ns.colored("sell"), gain) end
  if reason == "drop" then return ("%s  KI erwartet -%s"):format(ns.colored("sell"), off(e.ai.change)) end
  if reason == "peak" then return ("%s  Event-Hoch%s"):format(ns.colored("sell"), gain) end
  if reason == "event" then
    local deadline = e.ai and e.ai.buyBy and (" bis " .. ns.shortDate(e.ai.buyBy)) or ""
    return ("%s  KI +%s%s%s"):format(ns.colored("invest"), off(e.ai and e.ai.change), deadline, gain)
  end
  local text = "Normalpreis " .. coins(e.normal)
  if e.noBuy == "falling" then text = text .. " · fällt seit Tagen" end
  return text
end

-- Reine Funktion: baut die Tooltip-Zeilen, damit sie ohne Client testbar ist.
-- r = ns.evaluate(...). Jede Zeile: { text, r, g, b, wrap }
function ns.tooltipLines(r, opts)
  local e = r.e
  local lines = {}
  lines[#lines + 1] = { "AH-Prognose: " .. headline(r), 1, 1, 1 }
  local now = r.price and ("Jetzt " .. coins(r.price) .. " · ") or "Gerade nicht im AH · "
  lines[#lines + 1] = { now .. "Normal " .. coins(e.normal), LIGHT[1], LIGHT[2], LIGHT[3] }
  local limits = ns.thresholdText(e)
  if limits ~= "" then lines[#lines + 1] = { limits, LIGHT[1], LIGHT[2], LIGHT[3] } end
  if e.ai and e.ai.event then
    local sign = (e.ai.change or 0) >= 0 and "+" or "-"
    lines[#lines + 1] = { ("%s: %s%s · %s"):format(e.ai.src == "ai" and "KI" or "Prognose", sign, off(e.ai.change), e.ai.event), GRAY[1], GRAY[2], GRAY[3], true }
  end
  if opts.shift then
    lines[#lines + 1] = { "Warum: " .. ns.explain(r), GRAY[1], GRAY[2], GRAY[3], true }
  else
    lines[#lines + 1] = { "(Shift: Begründung)", GRAY[1], GRAY[2], GRAY[3] }
  end
  if opts.ageHours and opts.ageHours > ns.STALE_HOURS then
    lines[#lines + 1] = { ("Daten sind %d h alt. Läuft der Companion?"):format(math.floor(opts.ageHours)), 1, 0.4, 0.4 }
  end
  return lines
end

local function addTo(tooltip, itemId)
  if not itemId then return end
  local e = ns.entry(itemId)
  if not e then return end
  tooltip:AddLine(" ")
  local r = ns.evaluate(itemId, e, ns.freshScan())
  for _, l in ipairs(ns.tooltipLines(r, { shift = IsShiftKeyDown(), ageHours = ns.dataAgeHours() })) do
    tooltip:AddLine(l[1], l[2], l[3], l[4], l[5])
  end
end

local function idFromLink(link)
  return link and tonumber(string.match(link, "item:(%d+)"))
end

if TooltipDataProcessor and TooltipDataProcessor.AddTooltipPostCall and Enum and Enum.TooltipDataType then
  TooltipDataProcessor.AddTooltipPostCall(Enum.TooltipDataType.Item, function(tooltip, data)
    if tooltip == GameTooltip or tooltip == ItemRefTooltip then addTo(tooltip, data and data.id) end
  end)
else
  for _, tooltip in ipairs({ GameTooltip, ItemRefTooltip }) do
    tooltip:HookScript("OnTooltipSetItem", function(self)
      local _, link = self:GetItem()
      addTo(self, idFromLink(link))
    end)
  end
end
