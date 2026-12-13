// Helpers shared by the commander tools (mcp.ts) and the Zeus tools (mcp-zeus.ts).
import { ECHELONS, HQTFD, SYMBOL_SETS } from "../src/orbat/catalog.ts";
import type { Pt } from "../src/types.ts";

// ---- sides ----

export const SIDE_IDS = ["blufor", "redfor", "greenfor"] as const;
export type SideId = (typeof SIDE_IDS)[number];
// Stored side values (they also set the symbol affiliation): friend = BLUFOR, hostile = REDFOR, neutral = GREENFOR.
export const SIDE_DB: Record<SideId, string> = { blufor: "friend", redfor: "hostile", greenfor: "neutral" };
export const SIDE_NAME: Record<string, string> = { friend: "BLUFOR", hostile: "REDFOR", neutral: "GREENFOR", unknown: "Unknown" };
export const ZONE_NAME: Record<string, string> = { friend: "BLUFOR-held", hostile: "REDFOR-held", contested: "Contested" };

// ---- geometry: Arma world meters, x = east, y = north ----

/** Arma grid reference: 3 digits each (100 m) by default, 4 (10 m) or 5 (1 m) for more precision. */
export function grid(x: number, y: number, digits: 3 | 4 | 5 = 4): string {
  const div = { 3: 100, 4: 10, 5: 1 }[digits];
  const f = (v: number) => String(Math.max(0, Math.floor(v / div))).padStart(digits, "0");
  return `${f(x)} ${f(y)}`;
}

/** Accepts "x, y" in meters or a grid reference like "062 068", "0624 0689", "062068" or "06240689". */
export function parsePoint(s: string): Pt {
  const m = s.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (m) return [Number(m[1]), Number(m[2])];
  const digits = s.replace(/[^\d]/g, "");
  if (digits.length % 2 !== 0 || digits.length < 6 || digits.length > 10) {
    throw new Error(`"${s}" is not "x, y" meters or an even-length 6-10 digit grid reference`);
  }
  const half = digits.length / 2;
  const scale = 10 ** (5 - half);
  // Centre of the grid square, so a coarse reference means "somewhere in this square".
  return [Number(digits.slice(0, half)) * scale + scale / 2, Number(digits.slice(half)) * scale + scale / 2];
}

export const dist = (a: Pt, b: Pt) => Math.hypot(b[0] - a[0], b[1] - a[1]);
export const azimuth = (a: Pt, b: Pt) => ((Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI + 360) % 360;
const COMPASS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
export const compass = (deg: number) => COMPASS[Math.round(deg / 45) % 8];

// ---- symbols ----

const SET_LABEL = new Map(SYMBOL_SETS.map((s) => [s.code, s.label]));
const ENTITY_LABEL = new Map(SYMBOL_SETS.flatMap((s) => s.entities.map(([code, label]) => [`${s.code}:${code}`, label] as const)));
const ECHELON_LABEL = new Map(ECHELONS);
const HQTFD_LABEL = new Map(HQTFD);

/** What the map symbol says about a unit: its kind, size and whether it is a headquarters. */
export function describeSymbol(sidc: string) {
  const set = sidc.substring(4, 6);
  const hq = sidc.substring(7, 8);
  const echelon = sidc.substring(8, 10);
  const entity = sidc.substring(10, 16);
  return {
    type: ENTITY_LABEL.get(`${set}:${entity}`) ?? SET_LABEL.get(set) ?? "Unidentified",
    echelon: echelon === "00" ? undefined : ECHELON_LABEL.get(echelon),
    marker: hq === "0" ? undefined : HQTFD_LABEL.get(hq),
  };
}

export const json = (v: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(v, null, 1) }] });
