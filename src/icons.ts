// Item-Infos von Wowhead (Forever-Datenbank, enthält auch die neuen Forever-Items).
// Ein Tooltip-Aufruf pro Item liefert den Icon-Namen, eine Kategorie (aus dem
// Tooltip-Text) und bei Abgefangenen Kisten, womit man sie füllt. Die Bilder kommen
// vom Wowhead-CDN. Ergebnisse landen in der items-Tabelle, gefragt wird nur einmal.
import { htmlToText } from "./ai/sources.ts";
import { isCrate, kindFromTooltip, parseCrateNeeds } from "./categories.ts";
import type { Repo } from "./db/repo.ts";

/** locale 3 = Deutsch (Kategorie-Regeln), 0 = Englisch (Kisteninhalt für englische Clients) */
const TOOLTIP = (itemId: number, locale = 3) => `https://nether.wowhead.com/forever/tooltip/item/${itemId}?locale=${locale}`;
const ICON_RE = /^[a-z0-9_-]{1,100}$/i;
/** Items ohne Icon (unbekannt bei Wowhead) erst nach einer Woche nochmal fragen */
const RECHECK_MS = 7 * 86_400_000;

export type IconSize = "large" | "medium" | "small"; // 56, 36, 18 px

export const iconUrl = (icon: string, size: IconSize = "large") => `https://wow.zamimg.com/images/wow/icons/${size}/${icon}.jpg`;
export const wowheadUrl = (itemId: number) => `https://www.wowhead.com/forever/de/item=${itemId}`;

export interface ItemLookup {
  icon: string | null;
  quality: number | null;
  name: string | null;
  /** Kategorie aus dem Tooltip-Text, null wenn nicht eindeutig */
  kind: string | null;
  /** Nur bei Abgefangenen Kisten: womit man sie füllt */
  crateNeeds: Array<{ count: number; name: string }>;
}

/** Fragt Wowhead nach einem Item. null bei Netzwerkfehler (dann später nochmal), sonst das Ergebnis, auch wenn leer. */
export async function lookupItem(itemId: number, fetchImpl: typeof fetch = fetch, locale = 3): Promise<ItemLookup | null> {
  let res: Response;
  try {
    res = await fetchImpl(TOOLTIP(itemId, locale), { headers: { accept: "application/json", "user-agent": "wahp-server/1.0" } });
  } catch {
    return null;
  }
  if (res.status === 404) return { icon: null, quality: null, name: null, kind: null, crateNeeds: [] };
  if (!res.ok) return null;
  const d = (await res.json().catch(() => null)) as { icon?: unknown; quality?: unknown; name?: unknown; tooltip?: unknown } | null;
  const name = typeof d?.name === "string" && d.name.length > 0 && d.name.length <= 120 ? d.name : null;
  const text = typeof d?.tooltip === "string" ? htmlToText(d.tooltip) : "";
  return {
    icon: typeof d?.icon === "string" && ICON_RE.test(d.icon) ? d.icon.toLowerCase() : null,
    quality: Number.isInteger(d?.quality) && (d!.quality as number) >= 0 && (d!.quality as number) <= 8 ? (d!.quality as number) : null,
    name,
    kind: text ? kindFromTooltip(name ?? "", text) : null,
    crateNeeds: name && isCrate(name) ? parseCrateNeeds(text) : [],
  };
}

/** Alter Name */
export const lookupIcon = lookupItem;

/**
 * Holt fehlende Icons und Kategorien, höchstens `max` pro Aufruf und wenige Anfragen
 * gleichzeitig, damit Wowhead nicht überrannt wird. `force`: auch wenn schon bekannt
 * (für Kisten, deren Inhalt noch fehlt). Gibt die Anzahl neu gefundener Icons zurück.
 */
export async function resolveItemMeta(
  repo: Repo,
  itemIds: number[],
  opts: { now?: number; fetchImpl?: typeof fetch; concurrency?: number; max?: number; force?: boolean } = {},
): Promise<number> {
  const now = opts.now ?? Date.now();
  const unique = [...new Set(itemIds)];
  const todo = (opts.force ? unique : repo.missingMeta(unique, now - RECHECK_MS)).slice(0, opts.max ?? 300);
  let next = 0;
  let found = 0;
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 4, todo.length) }, async () => {
    while (next < todo.length) {
      const itemId = todo[next++]!;
      const info = await lookupItem(itemId, opts.fetchImpl);
      if (!info) continue; // Netz weg: beim nächsten Durchlauf nochmal
      repo.setItemMeta(itemId, { icon: info.icon, quality: info.quality, name: info.name, kind: info.kind }, now);
      if (info.crateNeeds.length > 0) {
        // Kisteninhalt auch auf Englisch, damit er zu Namen aus einem englischen Client passt
        const en = await lookupItem(itemId, opts.fetchImpl, 0);
        const names = new Set(info.crateNeeds.map((n) => n.name));
        repo.setCrateNeeds(itemId, [...info.crateNeeds, ...(en?.crateNeeds ?? []).filter((n) => !names.has(n.name))]);
      }
      if (info.icon) found += 1;
    }
  });
  await Promise.all(workers);
  return found;
}

/** Alter Name */
export const resolveIcons = resolveItemMeta;

/** Wowhead-XML eines Items: Händlerpreise, Quelle und Itemklasse */
const ITEM_XML = (itemId: number) => `https://www.wowhead.com/forever/item=${itemId}&xml`;
/** Wowheads Quellen-Typ für "wird von Händlern verkauft" */
const SOURCE_VENDOR = 5;

export interface VendorLookup {
  /** Händler zahlt so viel (Kupfer pro Stück), null = nicht verkäuflich */
  sell: number | null;
  /** Händler verkauft es für so viel, nur wenn ein Händler es führt */
  buy: number | null;
  classId: number | null;
  subclassId: number | null;
}

function cdataJson(xml: string, tag: string): Record<string, unknown> | null {
  const m = xml.match(new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]></${tag}>`));
  if (!m) return null;
  try {
    return JSON.parse(`{${m[1]}}`) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Fragt Wowhead nach Händlerpreisen. null bei Netzwerkfehler (später nochmal), sonst das Ergebnis, auch wenn leer. */
export async function lookupVendor(itemId: number, fetchImpl: typeof fetch = fetch): Promise<VendorLookup | null> {
  let res: Response;
  try {
    res = await fetchImpl(ITEM_XML(itemId), { headers: { accept: "application/xml", "user-agent": "Mozilla/5.0 (compatible; wahp-server/1.0)" } });
  } catch {
    return null;
  }
  if (!res.ok) return null;
  const xml = await res.text().catch(() => "");
  const empty: VendorLookup = { sell: null, buy: null, classId: null, subclassId: null };
  if (!xml.includes("<item ")) return xml.includes("<wowhead") ? empty : null; // unbekanntes Item / kaputte Antwort
  const json = cdataJson(xml, "json");
  const equip = cdataJson(xml, "jsonEquip");
  const int = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : null);
  const sources = Array.isArray(json?.source) ? (json!.source as unknown[]) : [];
  return {
    sell: int(equip?.sellprice),
    buy: sources.includes(SOURCE_VENDOR) ? int(equip?.buyprice) : null,
    classId: Number.isInteger(json?.classs) ? (json!.classs as number) : null,
    subclassId: Number.isInteger(json?.subclass) ? (json!.subclass as number) : null,
  };
}

/**
 * Holt fehlende Händlerpreise, höchstens `max` pro Aufruf, wenige Anfragen gleichzeitig.
 * Gibt die Anzahl der abgefragten Items zurück.
 */
export async function resolveVendors(
  repo: Repo,
  itemIds: number[],
  opts: { now?: number; fetchImpl?: typeof fetch; concurrency?: number; max?: number } = {},
): Promise<number> {
  const now = opts.now ?? Date.now();
  const todo = repo.missingVendor([...new Set(itemIds)]).slice(0, opts.max ?? 500);
  let next = 0;
  let done = 0;
  const workers = Array.from({ length: Math.min(opts.concurrency ?? 4, todo.length) }, async () => {
    while (next < todo.length) {
      const itemId = todo[next++]!;
      const info = await lookupVendor(itemId, opts.fetchImpl);
      if (!info) continue; // Netz weg: beim nächsten Durchlauf nochmal
      repo.setVendor(itemId, info, now);
      done += 1;
    }
  });
  await Promise.all(workers);
  return done;
}

/** Icons für eine Liste von Items, nur die bekannten */
export function iconsFor(repo: Repo, itemIds: number[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const [id, meta] of repo.itemMeta(itemIds)) if (meta.icon) out.set(id, meta.icon);
  return out;
}
