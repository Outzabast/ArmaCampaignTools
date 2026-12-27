// Key points on the map (towns, bridges, airfields...): their types and symbols, who controls them, victory points.
// Used by both the client and the server, so nothing here may depend on the DOM.
import type { MapPoint, PointControl } from "../types.ts";

export const POINT_CONTROLS: PointControl[] = ["friend", "hostile", "neutral", "contested"];
/** The sides that can hold a point, and so score its victory points. A contested point scores for nobody. */
export const SCORING_SIDES = ["friend", "hostile", "neutral"] as const;
export type ScoringSide = (typeof SCORING_SIDES)[number];

export interface PointType {
  /** Stored in map_points.type. */
  id: string;
  label: string;
  group: string;
  /** APP-6D installation entity. "120000" is an empty frame, which `text` fills when there is no standard icon. */
  entity: string;
  text?: string;
}

export const POINT_TYPES: PointType[] = [
  { id: "objective", label: "Objective", group: "Tactical", entity: "120000", text: "OBJ" },
  { id: "checkpoint", label: "Checkpoint", group: "Tactical", entity: "120000", text: "CP" },
  { id: "high-ground", label: "High ground", group: "Tactical", entity: "120000", text: "HILL" },
  { id: "crossroads", label: "Crossroads", group: "Tactical", entity: "120000", text: "X-RD" },
  { id: "border-crossing", label: "Border crossing", group: "Tactical", entity: "112102" },
  { id: "town", label: "Town / village", group: "Civilian", entity: "112300" },
  { id: "government", label: "Government building", group: "Civilian", entity: "120600" },
  { id: "hospital", label: "Hospital", group: "Civilian", entity: "120702" },
  { id: "school", label: "School", group: "Civilian", entity: "120402" },
  { id: "religious", label: "Church / religious site", group: "Civilian", entity: "121004" },
  { id: "farm", label: "Farm", group: "Civilian", entity: "120104" },
  { id: "prison", label: "Prison", group: "Civilian", entity: "112108" },
  { id: "bridge", label: "Bridge", group: "Transport", entity: "110701" },
  { id: "airfield", label: "Airfield", group: "Transport", entity: "120803" },
  { id: "helipad", label: "Helicopter landing site", group: "Transport", entity: "121305" },
  { id: "port", label: "Port / harbour", group: "Transport", entity: "121309" },
  { id: "ferry", label: "Ferry", group: "Transport", entity: "121304" },
  { id: "rail", label: "Railway station", group: "Transport", entity: "121307" },
  { id: "tunnel", label: "Tunnel", group: "Transport", entity: "121313" },
  { id: "power", label: "Power station", group: "Infrastructure", entity: "120502" },
  { id: "comms", label: "Communications tower", group: "Infrastructure", entity: "121203" },
  { id: "water", label: "Water supply", group: "Infrastructure", entity: "121400" },
  { id: "dam", label: "Dam", group: "Infrastructure", entity: "121402" },
  { id: "fuel", label: "Fuel storage", group: "Infrastructure", entity: "120504" },
  { id: "industry", label: "Factory / industrial site", group: "Infrastructure", entity: "120306" },
  { id: "mine", label: "Mine / quarry", group: "Infrastructure", entity: "111300" },
  { id: "base", label: "Military base", group: "Military", entity: "110000" },
  { id: "camp", label: "Camp", group: "Military", entity: "111900" },
  { id: "ammo", label: "Ammunition depot", group: "Military", entity: "110200" },
  { id: "missile", label: "Missile site", group: "Military", entity: "111400" },
  { id: "cbrn", label: "CBRN site", group: "Military", entity: "110600" },
];

const byId = new Map(POINT_TYPES.map((t) => [t.id, t]));
export const pointType = (id: string): PointType => byId.get(id) ?? POINT_TYPES[0];

const CONTESTED_FILL = "#f0a020"; // the contested-zone orange
const SI: Record<PointControl, string> = { friend: "3", hostile: "6", neutral: "4", contested: "1" };

/** The symbol's SIDC and milsymbol options: frame shape and colour show who controls the point. */
export function pointSymbol(type: string, control: PointControl) {
  const t = pointType(type);
  return {
    sidc: `100${SI[control]}200000${t.entity}0000`,
    options: {
      ...(t.text ? { specialHeadquarters: t.text } : {}),
      ...(control === "contested" ? { fillColor: CONTESTED_FILL } : {}),
    },
  };
}

/** Who controls a point in a snapshot; without one, who controls it now. */
export const controlAt = (p: MapPoint, snapshot?: { control: Record<string, PointControl> } | null): PointControl =>
  snapshot?.control[p.id] ?? p.control;

/** Victory points each side scores from the points it controls, given points whose `control` is already resolved. */
export function victoryPoints(points: MapPoint[]): Record<ScoringSide, number> {
  const out = { friend: 0, hostile: 0, neutral: 0 };
  for (const p of points) if (p.control !== "contested") out[p.control] += p.vp;
  return out;
}
