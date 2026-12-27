// Zeus / admin tools on /mcp. Unlike the commander tools in mcp.ts these have no side and no fog of war: they see
// every side in full and can create, change and delete operations, units, vehicles, templates, snapshots and SITREPs.
// They call the same db.ts functions as the app's /api routes.
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import * as d from "./db.ts";
import { ECHELONS, HQTFD, STATUS, SYMBOL_SETS } from "../src/orbat/catalog.ts";
import { MAPS } from "../src/map/config.ts";
import { POINT_TYPES } from "../src/orbat/points.ts";
import { buildTree, descendantIds } from "../src/orbat/rollup.ts";
import { VEHICLE_CATEGORIES, VEHICLE_STATUSES, type Frontline, type MapPoint, type Pt, type Sitrep, type Unit, type UnitVehicle, type VehicleType } from "../src/types.ts";
import { CONTROL_DB, CONTROL_IDS, SIDE_NAME, describeSymbol, grid, json, keyPoints, parsePoint, pointsAt } from "./mcp-common.ts";
import { imageResult, renderMap, resolveBox, viewArgs, type Marker } from "./map-view.ts";
import { getTile, tileSourceStatus } from "./tiles.ts";
import { getMap } from "../src/map/config.ts";

// ---- sides: Zeus can also place units on the "unknown" side ----

const ZEUS_SIDES = ["blufor", "redfor", "greenfor", "unknown"] as const;
type ZeusSide = (typeof ZEUS_SIDES)[number];
const TO_DB: Record<ZeusSide, string> = { blufor: "friend", redfor: "hostile", greenfor: "neutral", unknown: "unknown" };
const FROM_DB: Record<string, ZeusSide> = { friend: "blufor", hostile: "redfor", neutral: "greenfor", unknown: "unknown" };
const SI: Record<string, string> = { friend: "3", hostile: "6", neutral: "4", unknown: "1" };

const sideArg = z.enum(ZEUS_SIDES).describe("blufor, redfor, greenfor or unknown.");
const opArg = z.number().int().describe("Operation id (from list_operations).");
const unitArg = z.number().int().describe("Unit id (from zeus_get_operation).");
const snapArg = z.number().int().describe("Snapshot id (from zeus_get_operation).");
const pointArg = z.string().describe('Grid reference ("0624 0689", "062068") or "x, y" in Arma world meters.');

// ---- deletes ----

const DELETE_WARNING =
  "PERMANENT DELETE. This cannot be undone: there is no undo, recycle bin, version history or backup that any tool " +
  "can restore from, and nothing deleted can be recovered by you or by the user. Only call this when the user has " +
  "explicitly asked for this specific deletion; if there is any doubt, ask them first. To fix a mistake, edit instead of deleting.";
const confirmArg = z
  .literal(true)
  .describe("Must be true. Confirms the user asked for this deletion and that you understand it is permanent and cannot be undone.");
const destructive = { readOnlyHint: false, destructiveHint: true, idempotentHint: true } as const;
const additive = { readOnlyHint: false, destructiveHint: false, idempotentHint: false } as const;
const editing = { readOnlyHint: false, destructiveHint: false, idempotentHint: true } as const;
const deleted = (what: string, removed: Record<string, unknown>) =>
  json({ deleted: what, permanent: true, cannot_be_undone: true, removed });

// ---- symbols ----

const symbolArgs = {
  sidc: z
    .string()
    .regex(/^\d{20}$/)
    .optional()
    .describe("Raw 20-digit APP-6D SIDC, for symbols not in the catalog. Overrides the symbol fields; the side still sets the affiliation digit."),
  symbol_set: z.string().regex(/^\d{2}$/).optional().describe('Symbol set code from zeus_get_library, e.g. "10" land unit.'),
  entity: z.string().regex(/^\d{6}$/).optional().describe('Entity code from zeus_get_library, e.g. "121100" infantry, "120500" armor.'),
  echelon: z.string().regex(/^\d{2}$/).optional().describe('Echelon code, e.g. "12" squad, "14" platoon, "15" company, "16" battalion, "00" none.'),
  hq: z.string().regex(/^\d$/).optional().describe('HQ / task force code: "0" none, "2" headquarters, "4" task force, "6" task force HQ.'),
};
type SymbolInput = { sidc?: string; symbol_set?: string; entity?: string; echelon?: string; hq?: string };

/** Builds a SIDC from `base` (an existing unit's, or the app's default company of infantry) with the given parts replaced. */
function makeSidc(side: string, s: SymbolInput, base = "10031000151211000000"): string {
  const src = s.sidc ?? base;
  const set = s.sidc ? src.substring(4, 6) : (s.symbol_set ?? src.substring(4, 6));
  const hq = s.sidc ? src.substring(7, 8) : (s.hq ?? src.substring(7, 8));
  const ech = s.sidc ? src.substring(8, 10) : (s.echelon ?? src.substring(8, 10));
  const ent = s.sidc ? src.substring(10, 16) : (s.entity ?? src.substring(10, 16));
  return src.substring(0, 3) + SI[side] + set + src.substring(6, 7) + hq + ech + ent + src.substring(16);
}

const hasSymbol = (s: SymbolInput) => [s.sidc, s.symbol_set, s.entity, s.echelon, s.hq].some((v) => v !== undefined);

// ---- loading ----

async function opState(operationId: number) {
  const op = (await d.listOperations()).find((o) => o.id === operationId);
  if (!op) throw new Error(`No operation ${operationId}. Call list_operations for the ids.`);
  const s = await d.snapshot(operationId);
  return {
    op,
    units: s.units as unknown as Unit[],
    unitVehicles: s.unitVehicles as unknown as UnitVehicle[],
    vehicleTypes: s.vehicleTypes as unknown as VehicleType[],
    frontlines: s.frontlines as unknown as Frontline[],
    sitreps: s.sitreps as unknown as Sitrep[],
    points: s.mapPoints as unknown as MapPoint[],
  };
}

async function needUnit(id: number) {
  const u = (await d.getUnit(id)) as unknown as (Unit & { operation_id: number }) | undefined;
  if (!u) throw new Error(`No unit ${id}.`);
  return u;
}

async function needSnapshot(id: number) {
  const f = (await d.getFrontline(id)) as unknown as (Frontline & { operation_id: number }) | undefined;
  if (!f) throw new Error(`No snapshot ${id}.`);
  return f;
}

const unitBrief = (u: Unit) => ({ unit_id: u.id, name: u.name, side: FROM_DB[u.side], ...describeSymbol(u.sidc) });
const posOut = (p: Pt) => ({ grid: grid(p[0], p[1]), x: Math.round(p[0]), y: Math.round(p[1]) });

/**
 * Puts units on (or takes them off) the map in one snapshot, as the app does: the snapshot's positions change, and
 * when it is the latest snapshot (or there are none) so do the units' own x/y, which new snapshots start from.
 */
async function placeUnits(operationId: number, moves: { unit_id: number; at: Pt | null }[], snapshotId?: number) {
  const s = await opState(operationId);
  for (const m of moves) {
    if (!s.units.some((u) => u.id === m.unit_id)) throw new Error(`Unit ${m.unit_id} is not in operation ${operationId}.`);
  }
  const latest = s.frontlines.at(-1);
  const target = snapshotId === undefined ? latest : s.frontlines.find((f) => f.id === snapshotId);
  if (snapshotId !== undefined && !target) throw new Error(`Snapshot ${snapshotId} is not in operation ${operationId}.`);
  if (target) await d.updateFrontline(target.id, { positions: Object.fromEntries(moves.map((m) => [m.unit_id, m.at])) });
  if (!target || target.id === latest?.id) {
    for (const m of moves) await d.updateUnit(m.unit_id, { x: m.at?.[0] ?? null, y: m.at?.[1] ?? null });
  }
  return target ? { snapshot_id: target.id, is_latest: target.id === latest?.id } : { snapshot_id: null, note: "No snapshots yet: set the units' current positions." };
}

// ---- tools ----

export function registerZeusTools(server: McpServer) {
  // ---- reading ----

  server.registerTool(
    "zeus_get_operation",
    {
      title: "Zeus: whole operation",
      description:
        "Everything in one operation, every side in full: background, alliances, every unit as an ORBAT tree with ids, symbol, " +
        "its own personnel and vehicles (not rolled up), notes and current position, the key points with their control and victory points as of the latest snapshot, plus the snapshot list with which SITREPs are filed. " +
        "Use the ids from here with the other zeus_ tools.",
      inputSchema: { operation_id: opArg, side: sideArg.optional().describe("Only this side's units (default: all sides).") },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side }) => {
      const s = await opState(operation_id);
      const tree = buildTree(s.units, s.unitVehicles);
      const typeName = new Map(s.vehicleTypes.map((t) => [t.id, t]));
      const node = (u: Unit): unknown => ({
        ...unitBrief(u),
        designation: u.designation || undefined,
        sidc: u.sidc,
        personnel: { active: u.pers_active, wounded: u.pers_wounded, kia: u.pers_kia, mia: u.pers_mia },
        vehicles: s.unitVehicles
          .filter((v) => v.unit_id === u.id)
          .map((v) => ({ vehicle_type_id: v.vehicle_type_id, type: typeName.get(v.vehicle_type_id)?.name, ...Object.fromEntries(VEHICLE_STATUSES.map((k) => [k, v[k]])) })),
        notes: u.notes || undefined,
        sort: u.sort,
        current_position: u.x != null && u.y != null ? posOut([u.x, u.y]) : null,
        subordinates: (tree.children.get(u.id) ?? []).map(node),
      });
      const roots = (tree.children.get(null) ?? []).filter((u) => !side || u.side === TO_DB[side]);
      return json({
        operation: { operation_id: s.op.id, name: s.op.name, map_id: s.op.map_id, created_at: s.op.created_at },
        background: { text: s.op.situation, author: s.op.situation_author || undefined, updated_at: s.op.situation_updated_at },
        alliances: (s.op.alliances as string[][]).map((p) => p.map((x) => FROM_DB[x])),
        formations: roots.map(node),
        key_points: keyPoints(s.points, s.frontlines.at(-1)),
        snapshots: s.frontlines.map((f) => ({
          snapshot_id: f.id,
          label: f.label || undefined,
          taken_at: f.taken_at,
          unit_positions_recorded: f.positions_recorded !== false,
          units_on_map: Object.keys(f.positions).filter((id) => s.units.some((u) => String(u.id) === id)).length,
          sitreps_filed: s.sitreps.filter((r) => r.frontline_id === f.id).map((r) => FROM_DB[r.side]),
        })),
      });
    },
  );

  server.registerTool(
    "zeus_get_snapshot",
    {
      title: "Zeus: whole snapshot",
      description:
        "One snapshot in full: label and time, every zone and front line with its points in meters (the input zeus_update_snapshot takes), " +
        "who controlled each key point, where every unit of every side was, and every side's SITREP.",
      inputSchema: { snapshot_id: snapArg },
      annotations: { readOnlyHint: true },
    },
    async ({ snapshot_id }) => {
      const f = await needSnapshot(snapshot_id);
      const s = await opState(f.operation_id);
      const full = s.frontlines.find((x) => x.id === f.id)!;
      return json({
        snapshot_id: full.id,
        operation_id: f.operation_id,
        label: full.label,
        taken_at: full.taken_at,
        is_latest: s.frontlines.at(-1)?.id === full.id,
        unit_positions_recorded: full.positions_recorded !== false,
        shapes: full.shapes,
        key_points: keyPoints(s.points, full),
        units_on_map: s.units.filter((u) => full.positions[String(u.id)]).map((u) => ({ ...unitBrief(u), ...posOut(full.positions[String(u.id)]) })),
        units_off_map: s.units.filter((u) => !full.positions[String(u.id)]).map(unitBrief),
        sitreps: s.sitreps
          .filter((r) => r.frontline_id === full.id)
          .map((r) => ({ side: FROM_DB[r.side], author: r.author || undefined, updated_at: r.updated_at, text: r.body })),
      });
    },
  );

  server.registerTool(
    "zeus_view_map",
    {
      title: "Zeus: view the map",
      description:
        "An image of part of the operation's map, north up, with the grid (3-digit, 100 m grid numbers), the frontline zones, key points and " +
        "every side's units labelled with their designation or name (no fog of war). Topo layer for terrain (towns, roads, rivers, " +
        "bridges, woods, contours), aerial for imagery. Give centre + size_m or two corners (from, to); with neither it shows the whole map. " +
        "Defaults to the latest snapshot.",
      inputSchema: { operation_id: opArg, snapshot_id: snapArg.optional(), ...viewArgs },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, snapshot_id, ...view }) => {
      const s = await opState(operation_id);
      const map = getMap(s.op.map_id as string);
      const box = resolveBox(map, view);
      const f = snapshot_id === undefined ? s.frontlines.at(-1) : s.frontlines.find((x) => x.id === snapshot_id);
      if (snapshot_id !== undefined && !f) throw new Error(`Snapshot ${snapshot_id} is not in operation ${operation_id}.`);
      const markers: Marker[] = [];
      if (view.show_units !== false) {
        for (const u of s.units) {
          const p: Pt | undefined = f ? f.positions[String(u.id)] : u.x != null && u.y != null ? [u.x, u.y] : undefined;
          if (p) markers.push({ at: p, side: u.side, hq: describeSymbol(u.sidc).marker === "Headquarters", label: u.designation || u.name });
        }
      }
      const layer = view.layer ?? "topo";
      const r = await renderMap({ map, box, layer, shapes: f && view.show_zones !== false ? f.shapes : [], points: view.show_points === false ? [] : pointsAt(s.points, f), markers, getTile }).catch((e) => {
        throw new Error(`${e instanceof Error ? e.message : e}. ${tileSourceStatus()}`);
      });
      return imageResult(r.image, {
        map: map.name,
        snapshot: f ? { snapshot_id: f.id, label: f.label, taken_at: f.taken_at } : null,
        layer,
        south_west: grid(box.x0, box.y0),
        north_east: grid(box.x1, box.y1),
        image_px: [r.width, r.height],
        meters_per_pixel: r.meters_per_pixel,
        missing_tiles: r.missing_tiles || undefined,
      });
    },
  );

  server.registerTool(
    "zeus_get_library",
    {
      title: "Zeus: shared library and codes",
      description:
        "Things shared by every operation: the vehicle type library (ids for zeus_set_unit_vehicles), saved ORBAT templates " +
        "(ids for zeus_create_unit), the maps, vehicle categories, and the symbol codes (symbol sets and entities, echelons, HQ markers).",
      annotations: { readOnlyHint: true },
    },
    async () => {
      return json({
        vehicle_types: (await d.listVehicleTypes()).map((t) => ({ vehicle_type_id: t.id, name: t.name, category: t.category })),
        templates: (await d.listTemplates()).map((t) => ({ ...t, side: FROM_DB[t.side as string] })),
        maps: MAPS.map((m) => ({ map_id: m.id, name: m.name, size_m: m.worldSize })),
        vehicle_categories: VEHICLE_CATEGORIES,
        symbols: {
          symbol_sets: SYMBOL_SETS.map((s) => ({ symbol_set: s.code, label: s.label, entities: s.entities.map(([entity, label]) => ({ entity, label })) })),
          echelons: ECHELONS.map(([echelon, label]) => ({ echelon, label })),
          hq: HQTFD.map(([hq, label]) => ({ hq, label })),
          status: STATUS.map(([code, label]) => ({ code, label })),
        },
      });
    },
  );

  // ---- operations ----

  server.registerTool(
    "zeus_create_operation",
    {
      title: "Zeus: create operation",
      description: "Creates an empty operation on a map.",
      inputSchema: {
        name: z.string().min(1),
        map_id: z.enum(MAPS.map((m) => m.id) as [string, ...string[]]).optional().describe("Map (default vt7). See zeus_get_library."),
      },
      annotations: additive,
    },
    async ({ name, map_id }) => {
      const o = await d.createOperation({ name, map_id: map_id ?? MAPS[0].id });
      return json({ created: true, operation_id: o!.id, name: o!.name, map_id: o!.map_id });
    },
  );

  server.registerTool(
    "zeus_update_operation",
    {
      title: "Zeus: edit operation",
      description:
        "Renames an operation, rewrites its background (the situation write-up every side reads; an empty string clears it), " +
        "or sets which sides are allied. Omitted fields stay as they are.",
      inputSchema: {
        operation_id: opArg,
        name: z.string().min(1).optional(),
        background: z.string().optional().describe("Replaces the whole background text."),
        background_author: z.string().optional().describe("Shown as the background's author (only with background)."),
        alliances: z
          .array(z.tuple([sideArg, sideArg]))
          .optional()
          .describe('Replaces all alliances, e.g. [["blufor","greenfor"]]. [] removes them.'),
      },
      annotations: editing,
    },
    async ({ operation_id, name, background, background_author, alliances }) => {
      await opState(operation_id);
      const o = await d.updateOperation(operation_id, {
        name,
        situation: background,
        situation_author: background_author,
        alliances: alliances?.map((p) => p.map((x) => TO_DB[x])),
      });
      return json({ updated: true, operation_id, name: o!.name, alliances: (o!.alliances as string[][]).map((p) => p.map((x) => FROM_DB[x])) });
    },
  );

  server.registerTool(
    "zeus_delete_operation",
    {
      title: "Zeus: DELETE operation (permanent)",
      description: `${DELETE_WARNING} Deletes the operation and everything in it: all units of every side, their vehicles, every snapshot and every SITREP. The shared vehicle library and templates stay.`,
      inputSchema: { operation_id: opArg, confirm_permanent_delete: confirmArg },
      annotations: destructive,
    },
    async ({ operation_id }) => {
      const s = await opState(operation_id);
      await d.deleteOperation(operation_id);
      return deleted(`operation ${operation_id} "${s.op.name}"`, { units: s.units.length, snapshots: s.frontlines.length, sitreps: s.sitreps.length });
    },
  );

  // ---- units ----

  server.registerTool(
    "zeus_create_unit",
    {
      title: "Zeus: create unit",
      description:
        "Adds a unit to an operation's ORBAT, at the top level or under a parent of the same side, optionally on the map. " +
        "With template_id it builds that saved template's whole subtree (with personnel and vehicles) instead, and the symbol and personnel fields are ignored.",
      inputSchema: {
        operation_id: opArg,
        side: sideArg,
        name: z.string().min(1).optional().describe("Required unless template_id is given (then it renames the template's top unit)."),
        designation: z.string().optional().describe("Short label shown on the map symbol, e.g. 1/A."),
        parent_id: z.number().int().optional().describe("Unit to report to (same side). Omit for a top-level formation."),
        template_id: z.number().int().optional().describe("Saved template to build from (zeus_get_library)."),
        ...symbolArgs,
        personnel_active: z.number().int().min(0).optional(),
        personnel_wounded: z.number().int().min(0).optional(),
        personnel_kia: z.number().int().min(0).optional(),
        personnel_mia: z.number().int().min(0).optional(),
        notes: z.string().optional().describe("Zeus notes."),
        position: pointArg.optional().describe("Put it on the map here. Omit to keep it off the map."),
        snapshot_id: z.number().int().optional().describe("Snapshot to place it in (default the latest)."),
      },
      annotations: additive,
    },
    async (a) => {
      const s = await opState(a.operation_id);
      const side = TO_DB[a.side];
      if (a.parent_id !== undefined) {
        const p = s.units.find((u) => u.id === a.parent_id);
        if (!p) throw new Error(`Unit ${a.parent_id} is not in operation ${a.operation_id}.`);
        if (p.side !== side) throw new Error(`Parent ${a.parent_id} is ${FROM_DB[p.side]}; a unit can only report to a unit of its own side.`);
      }
      const sort = s.units.filter((u) => u.parent_id === (a.parent_id ?? null)).reduce((m, u) => Math.max(m, u.sort + 1), 0);
      let unit: Unit;
      if (a.template_id !== undefined) {
        if (!(await d.getTemplate(a.template_id))) throw new Error(`No template ${a.template_id}.`);
        unit = (await d.instantiateTemplate(a.operation_id, a.template_id, { side, parent_id: a.parent_id ?? null, sort })) as unknown as Unit;
        const patch = { name: a.name, designation: a.designation, notes: a.notes };
        if (Object.values(patch).some((v) => v !== undefined)) unit = (await d.updateUnit(unit.id, patch)) as unknown as Unit;
      } else {
        if (!a.name) throw new Error("name is required (or give template_id).");
        unit = (await d.createUnit(a.operation_id, {
          side,
          parent_id: a.parent_id ?? null,
          name: a.name,
          designation: a.designation ?? "",
          sidc: makeSidc(side, a),
          pers_active: a.personnel_active ?? 0,
          pers_wounded: a.personnel_wounded ?? 0,
          pers_kia: a.personnel_kia ?? 0,
          pers_mia: a.personnel_mia ?? 0,
          notes: a.notes ?? "",
          sort,
        })) as unknown as Unit;
      }
      const placed = a.position ? await placeUnits(a.operation_id, [{ unit_id: unit.id, at: parsePoint(a.position) }], a.snapshot_id) : undefined;
      const after = await opState(a.operation_id);
      return json({
        created: true,
        ...unitBrief(unit),
        designation: unit.designation || undefined,
        sidc: unit.sidc,
        units_created: 1 + descendantIds(buildTree(after.units, after.unitVehicles), unit.id).length,
        placed: placed ? { ...placed, ...posOut(parsePoint(a.position!)) } : "off map",
      });
    },
  );

  server.registerTool(
    "zeus_update_unit",
    {
      title: "Zeus: edit unit",
      description:
        "Changes a unit: name, designation, symbol, personnel figures, notes, order among its siblings, its parent (moving it in the ORBAT), " +
        "or its side. A side change applies to the unit and all its subordinates, and only to a top-level unit (pass parent_id: null to make it one). " +
        "Omitted fields stay as they are. To move it on the map use zeus_move_units; for vehicles use zeus_set_unit_vehicles.",
      inputSchema: {
        unit_id: unitArg,
        name: z.string().min(1).optional(),
        designation: z.string().optional(),
        side: sideArg.optional(),
        parent_id: z.number().int().nullable().optional().describe("New parent (same side and operation), or null for top level."),
        ...symbolArgs,
        personnel_active: z.number().int().min(0).optional(),
        personnel_wounded: z.number().int().min(0).optional(),
        personnel_kia: z.number().int().min(0).optional(),
        personnel_mia: z.number().int().min(0).optional(),
        notes: z.string().optional().describe("Replaces the whole notes text."),
        sort: z.number().int().optional().describe("Order among siblings (lower first)."),
      },
      annotations: editing,
    },
    async (a) => {
      const u = await needUnit(a.unit_id);
      const parentAfter = a.parent_id !== undefined ? a.parent_id : u.parent_id;
      if (a.side !== undefined && TO_DB[a.side] !== u.side && parentAfter !== null) {
        throw new Error("A side change only applies to a top-level unit (it carries all subordinates with it). Pass parent_id: null in the same call.");
      }
      const patch: d.Row = {
        name: a.name,
        designation: a.designation,
        notes: a.notes,
        sort: a.sort,
        parent_id: a.parent_id,
        pers_active: a.personnel_active,
        pers_wounded: a.personnel_wounded,
        pers_kia: a.personnel_kia,
        pers_mia: a.personnel_mia,
      };
      if (a.parent_id !== undefined && a.parent_id !== null && a.sort === undefined) {
        const s = await opState(u.operation_id);
        patch.sort = s.units.filter((x) => x.parent_id === a.parent_id && x.id !== u.id).reduce((m, x) => Math.max(m, x.sort + 1), 0);
      }
      if (hasSymbol(a)) patch.sidc = makeSidc(u.side, a, u.sidc);
      if (a.side !== undefined && TO_DB[a.side] !== u.side) patch.side = TO_DB[a.side];
      const out = (await d.updateUnit(u.id, patch)) as unknown as Unit;
      return json({
        updated: true,
        ...unitBrief(out),
        designation: out.designation || undefined,
        sidc: out.sidc,
        parent_id: out.parent_id,
        personnel: { active: out.pers_active, wounded: out.pers_wounded, kia: out.pers_kia, mia: out.pers_mia },
      });
    },
  );

  server.registerTool(
    "zeus_move_units",
    {
      title: "Zeus: move units on the map",
      description:
        "Places units at positions in a snapshot (default the latest), or takes them off the map with position null. " +
        "Moving units in the latest snapshot also sets their current position, which the next snapshot starts from. Any side's units.",
      inputSchema: {
        operation_id: opArg,
        snapshot_id: z.number().int().optional().describe("Snapshot to change (default the latest)."),
        moves: z
          .array(z.object({ unit_id: unitArg, position: pointArg.nullable().describe("Where it is, or null for off the map.") }))
          .min(1),
      },
      annotations: editing,
    },
    async ({ operation_id, snapshot_id, moves }) => {
      const parsed = moves.map((m) => ({ unit_id: m.unit_id, at: m.position === null ? null : parsePoint(m.position) }));
      const r = await placeUnits(operation_id, parsed, snapshot_id);
      return json({ moved: parsed.map((m) => ({ unit_id: m.unit_id, ...(m.at ? posOut(m.at) : { position: "off map" }) })), ...r });
    },
  );

  server.registerTool(
    "zeus_delete_unit",
    {
      title: "Zeus: DELETE unit (permanent)",
      description: `${DELETE_WARNING} Deletes the unit AND every subordinate unit under it at every level, with all their personnel figures, vehicles, notes and map positions. To keep the subordinates, first move them elsewhere with zeus_update_unit.`,
      inputSchema: { unit_id: unitArg, confirm_permanent_delete: confirmArg },
      annotations: destructive,
    },
    async ({ unit_id }) => {
      const u = await needUnit(unit_id);
      const s = await opState(u.operation_id);
      const tree = buildTree(s.units, s.unitVehicles);
      const subs = descendantIds(tree, u.id);
      await d.deleteUnit(u.id);
      return deleted(`unit ${u.id} "${u.name}" (${FROM_DB[u.side]})`, {
        subordinate_units: subs.length,
        subordinates: subs.map((id) => s.units.find((x) => x.id === id)!.name),
      });
    },
  );

  // ---- vehicles ----

  server.registerTool(
    "zeus_set_unit_vehicles",
    {
      title: "Zeus: set a unit's vehicles",
      description:
        "Sets how many vehicles of one type a unit holds, by status. Omitted statuses keep their current count (0 for a type the unit did not hold). " +
        "Vehicle type ids come from zeus_get_library; add a missing type with zeus_create_vehicle_type.",
      inputSchema: {
        unit_id: unitArg,
        vehicle_type_id: z.number().int(),
        operational: z.number().int().min(0).optional(),
        damaged: z.number().int().min(0).optional(),
        destroyed: z.number().int().min(0).optional(),
        abandoned: z.number().int().min(0).optional(),
        captured: z.number().int().min(0).optional(),
      },
      annotations: editing,
    },
    async (a) => {
      const u = await needUnit(a.unit_id);
      const t = await d.getVehicleType(a.vehicle_type_id);
      if (!t) throw new Error(`No vehicle type ${a.vehicle_type_id}. See zeus_get_library.`);
      const cur = await d.getUnitVehicle(u.id, a.vehicle_type_id);
      const counts = Object.fromEntries(VEHICLE_STATUSES.map((k) => [k, a[k] ?? Number(cur?.[k] ?? 0)]));
      await d.setUnitVehicle(u.id, a.vehicle_type_id, counts);
      return json({ updated: true, unit_id: u.id, unit: u.name, vehicle_type_id: t.id, type: t.name, ...counts });
    },
  );

  server.registerTool(
    "zeus_remove_unit_vehicle",
    {
      title: "Zeus: REMOVE a vehicle type from a unit (permanent)",
      description: `${DELETE_WARNING} Removes every vehicle of this type from this one unit, with all its status counts. To record losses, use zeus_set_unit_vehicles to mark vehicles destroyed instead.`,
      inputSchema: { unit_id: unitArg, vehicle_type_id: z.number().int(), confirm_permanent_delete: confirmArg },
      annotations: destructive,
    },
    async ({ unit_id, vehicle_type_id }) => {
      const u = await needUnit(unit_id);
      const cur = await d.getUnitVehicle(unit_id, vehicle_type_id);
      if (!cur) throw new Error(`Unit ${unit_id} holds no vehicles of type ${vehicle_type_id}.`);
      const t = await d.getVehicleType(vehicle_type_id);
      await d.removeUnitVehicle(unit_id, vehicle_type_id);
      return deleted(`${t?.name ?? `vehicle type ${vehicle_type_id}`} from unit ${unit_id} "${u.name}"`, Object.fromEntries(VEHICLE_STATUSES.map((k) => [k, cur[k]])));
    },
  );

  server.registerTool(
    "zeus_create_vehicle_type",
    {
      title: "Zeus: add vehicle type",
      description: "Adds a vehicle type to the shared library (used by every operation). If the name exists, returns that type instead.",
      inputSchema: { name: z.string().min(1), category: z.enum(VEHICLE_CATEGORIES) },
      annotations: editing,
    },
    async ({ name, category }) => {
      const existed = (await d.listVehicleTypes()).some((t) => t.name === name.trim());
      const t = await d.createVehicleType(name.trim(), category);
      return json({ vehicle_type_id: t!.id, name: t!.name, category: t!.category, already_existed: existed });
    },
  );

  server.registerTool(
    "zeus_update_vehicle_type",
    {
      title: "Zeus: edit vehicle type",
      description: "Renames a vehicle type or changes its category, everywhere it is used.",
      inputSchema: { vehicle_type_id: z.number().int(), name: z.string().min(1).optional(), category: z.enum(VEHICLE_CATEGORIES).optional() },
      annotations: editing,
    },
    async ({ vehicle_type_id, name, category }) => {
      if (!(await d.getVehicleType(vehicle_type_id))) throw new Error(`No vehicle type ${vehicle_type_id}.`);
      const t = await d.updateVehicleType(vehicle_type_id, { name: name?.trim(), category });
      return json({ updated: true, vehicle_type_id: t!.id, name: t!.name, category: t!.category });
    },
  );

  server.registerTool(
    "zeus_delete_vehicle_type",
    {
      title: "Zeus: DELETE vehicle type (permanent)",
      description: `${DELETE_WARNING} Deletes the type from the shared library AND removes every vehicle of that type from every unit in EVERY operation, with their status counts. The result lists what was removed.`,
      inputSchema: { vehicle_type_id: z.number().int(), confirm_permanent_delete: confirmArg },
      annotations: destructive,
    },
    async ({ vehicle_type_id }) => {
      const t = await d.getVehicleType(vehicle_type_id);
      if (!t) throw new Error(`No vehicle type ${vehicle_type_id}.`);
      const usage = await d.vehicleTypeUsage(vehicle_type_id);
      await d.deleteVehicleType(vehicle_type_id);
      return deleted(`vehicle type ${t.id} "${t.name}"`, { units_that_held_it: usage });
    },
  );

  // ---- templates ----

  server.registerTool(
    "zeus_save_template",
    {
      title: "Zeus: save unit as template",
      description:
        "Saves a unit and its whole subtree as a reusable template (shared across operations) at full strength: casualties count as active, " +
        "every vehicle as operational. Build copies with zeus_create_unit template_id.",
      inputSchema: { unit_id: unitArg, name: z.string().optional().describe("Template name (default the unit's name).") },
      annotations: additive,
    },
    async ({ unit_id, name }) => {
      await needUnit(unit_id);
      const list = await d.createTemplate(unit_id, { name });
      const t = list.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
      return json({ created: true, template_id: t.id, name: t.name, side: FROM_DB[t.side as string], unit_count: t.unit_count });
    },
  );

  server.registerTool(
    "zeus_rename_template",
    {
      title: "Zeus: rename template",
      description: "Renames a saved template.",
      inputSchema: { template_id: z.number().int(), name: z.string().min(1) },
      annotations: editing,
    },
    async ({ template_id, name }) => {
      if (!(await d.getTemplate(template_id))) throw new Error(`No template ${template_id}.`);
      await d.renameTemplate(template_id, { name });
      return json({ updated: true, template_id, name: name.trim() });
    },
  );

  server.registerTool(
    "zeus_delete_template",
    {
      title: "Zeus: DELETE template (permanent)",
      description: `${DELETE_WARNING} Deletes the saved template. Units already built from it are not affected.`,
      inputSchema: { template_id: z.number().int(), confirm_permanent_delete: confirmArg },
      annotations: destructive,
    },
    async ({ template_id }) => {
      const t = await d.getTemplate(template_id);
      if (!t) throw new Error(`No template ${template_id}.`);
      await d.deleteTemplate(template_id);
      return deleted(`template ${t.id} "${t.name}"`, {});
    },
  );

  // ---- snapshots ----

  const shapeArg = z.object({
    id: z.string().optional().describe("Keep the id from zeus_get_snapshot when editing an existing shape; omit for a new one."),
    type: z.enum(["zone", "line"]).describe("zone: filled polygon; line: open polyline (front line)."),
    kind: z.enum(["friend", "hostile", "contested", "front"]).describe("friend = BLUFOR-held, hostile = REDFOR-held, contested; front for lines."),
    label: z.string().optional(),
    points: z.array(z.tuple([z.number(), z.number()])).min(2).describe("[x, y] in meters (x east, y north). Zones need at least 3."),
  });

  server.registerTool(
    "zeus_create_snapshot",
    {
      title: "Zeus: create snapshot",
      description:
        "Adds a snapshot (the battle at one moment) to the timeline. By default it starts as a copy of the latest snapshot's zones and unit positions; " +
        "then change it with zeus_update_snapshot and zeus_move_units.",
      inputSchema: {
        operation_id: opArg,
        taken_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).describe("Local date-time YYYY-MM-DDTHH:mm. Orders the timeline."),
        label: z.string().optional(),
        copy_from_snapshot_id: z.number().int().optional().describe("Copy this snapshot instead of the latest."),
        empty: z.boolean().optional().describe("Start with no zones, units at their current positions, instead of copying."),
      },
      annotations: additive,
    },
    async ({ operation_id, taken_at, label, copy_from_snapshot_id, empty }) => {
      const s = await opState(operation_id);
      const src = empty ? undefined : copy_from_snapshot_id !== undefined ? s.frontlines.find((f) => f.id === copy_from_snapshot_id) : s.frontlines.at(-1);
      if (copy_from_snapshot_id !== undefined && !src) throw new Error(`Snapshot ${copy_from_snapshot_id} is not in operation ${operation_id}.`);
      const f = (await d.createFrontline(operation_id, { taken_at, label: label ?? "", copy_from: src?.id })) as unknown as Frontline;
      return json({ created: true, snapshot_id: f.id, label: f.label, taken_at: f.taken_at, copied_from: src?.id ?? null, zones: f.shapes.length, units_on_map: Object.keys(f.positions).length });
    },
  );

  server.registerTool(
    "zeus_update_snapshot",
    {
      title: "Zeus: edit snapshot",
      description:
        "Changes a snapshot's label or time, or replaces its zones and front lines. `shapes` REPLACES ALL of the snapshot's shapes: " +
        "shapes left out are removed for good, so read them with zeus_get_snapshot first and send back the full list with your changes. " +
        "Unit positions are changed with zeus_move_units.",
      inputSchema: {
        snapshot_id: snapArg,
        label: z.string().optional(),
        taken_at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/).optional(),
        shapes: z.array(shapeArg).optional(),
      },
      annotations: editing,
    },
    async ({ snapshot_id, label, taken_at, shapes }) => {
      const before = await needSnapshot(snapshot_id);
      if (shapes?.some((sh) => sh.type === "zone" && sh.points.length < 3)) throw new Error("A zone needs at least 3 points.");
      const f = (await d.updateFrontline(snapshot_id, {
        label,
        taken_at,
        shapes: shapes?.map((sh) => ({ id: sh.id ?? randomUUID(), type: sh.type, kind: sh.kind, label: sh.label ?? "", points: sh.points })),
      })) as unknown as Frontline;
      return json({
        updated: true,
        snapshot_id: f.id,
        label: f.label,
        taken_at: f.taken_at,
        shapes: shapes ? { before: before.shapes.length, after: f.shapes.length } : undefined,
      });
    },
  );

  server.registerTool(
    "zeus_delete_snapshot",
    {
      title: "Zeus: DELETE snapshot (permanent)",
      description: `${DELETE_WARNING} Deletes the snapshot from the timeline with its zones, front lines, recorded unit positions and every side's SITREP for it. Units themselves are not deleted.`,
      inputSchema: { snapshot_id: snapArg, confirm_permanent_delete: confirmArg },
      annotations: destructive,
    },
    async ({ snapshot_id }) => {
      const f = await needSnapshot(snapshot_id);
      const s = await opState(f.operation_id);
      const sitreps = s.sitreps.filter((r) => r.frontline_id === f.id).map((r) => FROM_DB[r.side]);
      await d.deleteFrontline(snapshot_id);
      return deleted(`snapshot ${f.id} "${f.label || f.taken_at}"`, { shapes: f.shapes.length, unit_positions: Object.keys(f.positions).length, sitreps });
    },
  );

  // ---- key points ----

  const pointIdArg = z.number().int().describe("Key point id (from zeus_get_operation).");
  const typeArg = z.enum(POINT_TYPES.map((t) => t.id) as [string, ...string[]]).describe("What the place is; sets its map symbol.");
  const controlArg = z.enum(CONTROL_IDS).describe("Who officially controls it. A contested point scores for nobody.");
  const vpArg = z.number().int().min(0).max(1_000_000).describe("Victory points for the side that controls it (0 = none).");
  const needPoint = async (id: number) => {
    const p = (await d.getMapPoint(id)) as unknown as (MapPoint & { operation_id: number }) | undefined;
    if (!p) throw new Error(`No key point ${id}.`);
    return p;
  };

  server.registerTool(
    "zeus_create_point",
    {
      title: "Zeus: create key point",
      description:
        "Marks an important place on the map (town, bridge, airfield, objective...) with who controls it and an optional victory point value. " +
        "It appears in every snapshot, starting under the same control in each; change one snapshot with zeus_update_point.",
      inputSchema: { operation_id: opArg, name: z.string().trim().min(1), type: typeArg, position: pointArg, control: controlArg.optional(), victory_points: vpArg.optional() },
      annotations: additive,
    },
    async ({ operation_id, name, type, position, control, victory_points }) => {
      await opState(operation_id);
      const [x, y] = parsePoint(position);
      const p = (await d.createMapPoint(operation_id, { name, type, x, y, vp: victory_points, control: control && CONTROL_DB[control] })) as unknown as MapPoint;
      return json({ created: true, ...keyPoints([p]).points[0] });
    },
  );

  server.registerTool(
    "zeus_update_point",
    {
      title: "Zeus: edit key point",
      description:
        "Changes a key point. `control` changes one snapshot only (default the latest); name, type, position and victory points apply to every snapshot. " +
        "Omitted fields stay as they are.",
      inputSchema: {
        point_id: pointIdArg,
        name: z.string().trim().min(1).optional(),
        type: typeArg.optional(),
        position: pointArg.optional(),
        victory_points: vpArg.optional(),
        control: controlArg.optional(),
        snapshot_id: z.number().int().optional().describe("Snapshot the control change applies to (default the latest)."),
      },
      annotations: editing,
    },
    async ({ point_id, name, type, position, victory_points, control, snapshot_id }) => {
      const before = await needPoint(point_id);
      const at = position === undefined ? undefined : parsePoint(position);
      await d.updateMapPoint(point_id, { name, type, x: at?.[0], y: at?.[1], vp: victory_points, control: control && CONTROL_DB[control], snapshot_id });
      const s = await opState(before.operation_id);
      const f = snapshot_id === undefined ? s.frontlines.at(-1) : s.frontlines.find((x) => x.id === snapshot_id);
      const all = keyPoints(s.points, f);
      return json({ updated: true, snapshot_id: f?.id ?? null, ...all.points.find((p) => p.point_id === point_id), side_totals: all.victory_points });
    },
  );

  server.registerTool(
    "zeus_delete_point",
    {
      title: "Zeus: DELETE key point (permanent)",
      description: `${DELETE_WARNING} Deletes the key point from every snapshot, with its victory points and who controlled it when.`,
      inputSchema: { point_id: pointIdArg, confirm_permanent_delete: confirmArg },
      annotations: destructive,
    },
    async ({ point_id }) => {
      const p = await needPoint(point_id);
      await d.deleteMapPoint(point_id);
      return deleted(`key point ${p.id} "${p.name}"`, { victory_points: p.vp });
    },
  );

  // ---- SITREPs ----

  server.registerTool(
    "zeus_set_sitrep",
    {
      title: "Zeus: write a SITREP",
      description: "Writes any side's SITREP for a snapshot, replacing that side's existing one if there is one.",
      inputSchema: { snapshot_id: snapArg, side: sideArg, author: z.string(), body: z.string().min(1) },
      annotations: editing,
    },
    async ({ snapshot_id, side, author, body }) => {
      const f = await needSnapshot(snapshot_id);
      const s = await opState(f.operation_id);
      const existed = s.sitreps.some((r) => r.frontline_id === f.id && r.side === TO_DB[side]);
      await d.setSitrep(f.id, TO_DB[side], { author, body });
      return json({ saved: true, snapshot_id: f.id, side, replaced_existing: existed });
    },
  );

  server.registerTool(
    "zeus_delete_sitrep",
    {
      title: "Zeus: DELETE a SITREP (permanent)",
      description: `${DELETE_WARNING} Deletes one side's SITREP for a snapshot; that side goes back to "no report".`,
      inputSchema: { snapshot_id: snapArg, side: sideArg, confirm_permanent_delete: confirmArg },
      annotations: destructive,
    },
    async ({ snapshot_id, side }) => {
      const f = await needSnapshot(snapshot_id);
      const s = await opState(f.operation_id);
      const r = s.sitreps.find((x) => x.frontline_id === f.id && x.side === TO_DB[side]);
      if (!r) throw new Error(`${SIDE_NAME[TO_DB[side]]} has no SITREP for snapshot ${f.id}.`);
      await d.deleteSitrep(f.id, TO_DB[side]);
      return deleted(`${side} SITREP for snapshot ${f.id}`, { author: r.author || undefined, length_chars: r.body.length });
    },
  );
}
