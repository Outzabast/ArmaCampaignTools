export type Side = "friend" | "hostile" | "neutral" | "unknown";
export const SIDES: Side[] = ["friend", "hostile", "neutral", "unknown"];
export const SIDE_LABEL: Record<Side, string> = {
  friend: "BLUFOR",
  hostile: "REDFOR",
  neutral: "GREENFOR",
  unknown: "Unknown",
};

export const VEHICLE_CATEGORIES = ["wheeled", "tracked", "rotary", "fixed-wing", "naval", "static", "other"] as const;
export type VehicleCategory = (typeof VEHICLE_CATEGORIES)[number];

export interface Unit {
  id: number;
  parent_id: number | null;
  side: Side;
  name: string;
  designation: string;
  sidc: string;
  x: number | null;
  y: number | null;
  pers_active: number;
  pers_wounded: number;
  pers_kia: number;
  pers_mia: number;
  notes: string;
  sort: number;
}

export interface VehicleType {
  id: number;
  name: string;
  category: VehicleCategory;
}

export interface UnitVehicle {
  unit_id: number;
  vehicle_type_id: number;
  operational: number;
  damaged: number;
  destroyed: number;
  abandoned: number;
  captured: number;
}

export const VEHICLE_STATUSES = ["operational", "damaged", "destroyed", "abandoned", "captured"] as const;
export type VehicleStatus = (typeof VEHICLE_STATUSES)[number];
export type VehicleCounts = Pick<UnitVehicle, VehicleStatus>;

/** A saved ORBAT subtree (shared across operations) that new units can be created from. */
export interface UnitTemplate {
  id: number;
  name: string;
  side: Side;
  created_at: string;
  unit_count: number;
}

export type ShapeKind = "friend" | "hostile" | "contested" | "front";
export type Pt = [x: number, y: number];

/** zones are filled polygons, lines are open polylines (front line). Points are Arma world meters. */
export interface Shape {
  id: string;
  type: "zone" | "line";
  kind: ShapeKind;
  label: string;
  points: Pt[];
}

/** Who officially holds a key point. */
export type PointControl = "friend" | "hostile" | "neutral" | "contested";

/** An important place on the map. Everything but who controls it is the same in every snapshot. */
export interface MapPoint {
  id: number;
  /** A POINT_TYPES id (src/orbat/points.ts); sets the symbol. */
  type: string;
  name: string;
  x: number;
  y: number;
  /** Victory points for the side that controls it; 0 = none. */
  vp: number;
  /** Control as of the newest snapshot; each snapshot keeps its own in Frontline.control. */
  control: PointControl;
}

export interface Frontline {
  id: number;
  label: string;
  taken_at: string; // local date-time, YYYY-MM-DDTHH:mm
  shapes: Shape[];
  /** Where each unit was at this snapshot, by unit id; units not listed are off the map. */
  positions: Record<string, Pt>;
  /** False when the positions were filled in later (snapshots from before positions were saved per snapshot). */
  positions_recorded: boolean;
  /** Who controlled each key point at this snapshot, by point id. */
  control: Record<string, PointControl>;
}

export interface Sitrep {
  frontline_id: number;
  side: Side;
  author: string;
  body: string;
  updated_at: string; // UTC, "YYYY-MM-DD HH:MM:SS"
}

export interface Operation {
  id: number;
  name: string;
  map_id: string;
  created_at: string;
  situation: string;
  situation_author: string;
  situation_updated_at: string | null;
  /** Allied side pairs; an allied side's units are shown in full to its partners in the commander tools. */
  alliances: [Side, Side][];
  unit_count: number;
  snapshot_count: number;
}
