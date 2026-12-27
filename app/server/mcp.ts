// MCP endpoint (/mcp) for an AI commander. Every tool is asked from one side's point of view:
// that side's own forces, reports and orders come back in full; other sides appear only as map contacts
// (where a unit is and what kind and size of unit it looks like), as a commander would see them.
// The frontline zones, key points and the operation background are common knowledge.
import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import * as d from "./db.ts";
import { CONTROL_NAME, SIDE_DB, SIDE_IDS, SIDE_NAME, ZONE_NAME, azimuth, compass, describeSymbol, dist, grid, json, keyPoints, parsePoint, pointsAt, type SideId } from "./mcp-common.ts";
import { registerZeusTools } from "./mcp-zeus.ts";
import { contactLabel, imageResult, renderMap, resolveBox, viewArgs, type Marker } from "./map-view.ts";
import { getTile, tileSourceStatus } from "./tiles.ts";
import { getMap } from "../src/map/config.ts";
import { buildTree, descendantIds, personnelTotal, rolledVehicles, vehicleTotal, type Totals, type Tree } from "../src/orbat/rollup.ts";
import type { Frontline, MapPoint, Pt, Shape, Sitrep, Unit, UnitVehicle, VehicleType } from "../src/types.ts";

const sideArg = z
  .enum(SIDE_IDS)
  .describe("The side you command. Tools show this side's forces in full and other sides only as observed contacts.");
const opArg = z.number().int().describe("Operation id (from list_operations).");
const snapArg = z.number().int().optional().describe("Snapshot id (from list_snapshots). Omit for the latest snapshot.");

// ---- geometry ----

function polygonArea(pts: Pt[]): number {
  let a = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x1, y1] = pts[i];
    const [x2, y2] = pts[(i + 1) % pts.length];
    a += x1 * y2 - x2 * y1;
  }
  return Math.abs(a) / 2;
}

function centroid(pts: Pt[]): Pt {
  const n = pts.length || 1;
  return [pts.reduce((a, p) => a + p[0], 0) / n, pts.reduce((a, p) => a + p[1], 0) / n];
}

/** Keeps at most `max` points, evenly spaced, so shapes stay readable. */
function thin(pts: Pt[], max: number): Pt[] {
  if (pts.length <= max) return pts;
  const step = (pts.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => pts[Math.round(i * step)]);
}

// ---- loading ----

interface OpData {
  op: d.Row;
  units: Unit[];
  tree: Tree;
  unitVehicles: UnitVehicle[];
  vehicleTypes: VehicleType[];
  frontlines: Frontline[];
  sitreps: Sitrep[];
  points: MapPoint[];
}

async function load(operationId: number): Promise<OpData> {
  const op = (await d.listOperations()).find((o) => o.id === operationId);
  if (!op) throw new Error(`No operation ${operationId}. Call list_operations for the ids.`);
  const s = await d.snapshot(operationId);
  const units = s.units as unknown as Unit[];
  const unitVehicles = s.unitVehicles as unknown as UnitVehicle[];
  return {
    op,
    units,
    tree: buildTree(units, unitVehicles),
    unitVehicles,
    vehicleTypes: s.vehicleTypes as unknown as VehicleType[],
    frontlines: s.frontlines as unknown as Frontline[],
    sitreps: s.sitreps as unknown as Sitrep[],
    points: s.mapPoints as unknown as MapPoint[],
  };
}

function pickSnapshot(o: OpData, id?: number): Frontline {
  if (!o.frontlines.length) throw new Error("This operation has no frontline snapshots yet.");
  if (id === undefined) return o.frontlines[o.frontlines.length - 1];
  const f = o.frontlines.find((x) => x.id === id);
  if (!f) throw new Error(`No snapshot ${id} in this operation. Call list_snapshots for the ids.`);
  return f;
}

const snapLabel = (f: Frontline) => ({ snapshot_id: f.id, label: f.label || null, taken_at: f.taken_at });

// ---- views ----

function strength(t: Totals) {
  const pers = personnelTotal(t);
  const veh = vehicleTotal(t);
  return {
    personnel: { active: t.active, wounded: t.wounded, kia: t.kia, mia: t.mia, total: pers, effective_pct: pers ? Math.round((t.active / pers) * 100) : null },
    vehicles: { operational: t.vOp, damaged: t.vDmg, destroyed: t.vKia, abandoned: t.vAbn, captured: t.vCap, total: veh, effective_pct: veh ? Math.round((t.vOp / veh) * 100) : null },
  };
}

function sideTotals(o: OpData, dbSide: string): Totals {
  const roots = (o.tree.children.get(null) ?? []).filter((u) => u.side === dbSide);
  const zero: Totals = { active: 0, wounded: 0, kia: 0, mia: 0, vOp: 0, vDmg: 0, vKia: 0, vAbn: 0, vCap: 0 };
  return roots.reduce((a, r) => {
    const t = o.tree.rolled.get(r.id)!;
    return { active: a.active + t.active, wounded: a.wounded + t.wounded, kia: a.kia + t.kia, mia: a.mia + t.mia, vOp: a.vOp + t.vOp, vDmg: a.vDmg + t.vDmg, vKia: a.vKia + t.vKia, vAbn: a.vAbn + t.vAbn, vCap: a.vCap + t.vCap };
  }, zero);
}

const at = (f: Frontline, u: Unit): Pt | undefined => f.positions[String(u.id)];

/** Snapshots from before positions were saved per snapshot hold positions filled in afterwards: not real history. */
const recorded = (f: Frontline) => f.positions_recorded !== false;
const NOT_RECORDED =
  "Unit positions were not recorded for this snapshot (it predates per-snapshot positions). The zones and SITREPs are accurate; where units were is unknown.";

/** Who a commander sees in full: their own side and any side the operation marks as allied with it. */
function perspective(o: OpData, side: SideId) {
  const me = SIDE_DB[side];
  const allies = new Set<string>();
  for (const [a, b] of (o.op.alliances as string[][] | undefined) ?? []) {
    if (a === me) allies.add(b);
    if (b === me) allies.add(a);
  }
  return {
    me,
    allies,
    allyNames: [...allies].map((a) => SIDE_NAME[a]),
    own: (u: Unit) => u.side === me,
    allied: (u: Unit) => allies.has(u.side),
    other: (u: Unit) => u.side !== me && !allies.has(u.side),
  };
}

function allyUnitBrief(o: OpData, u: Unit, pos: Pt | undefined) {
  return { side: SIDE_NAME[u.side], ...ownUnitBrief(o, u, pos) };
}

function ownUnitBrief(o: OpData, u: Unit, pos: Pt | undefined) {
  const parent = u.parent_id === null ? undefined : o.units.find((p) => p.id === u.parent_id);
  return {
    unit_id: u.id,
    name: u.name,
    designation: u.designation || undefined,
    ...describeSymbol(u.sidc),
    reports_to: parent ? { unit_id: parent.id, name: parent.name } : undefined,
    grid: pos ? grid(pos[0], pos[1]) : undefined,
    position_m: pos ? { x: Math.round(pos[0]), y: Math.round(pos[1]) } : undefined,
    strength: strength(o.tree.rolled.get(u.id)!),
  };
}

function contact(u: Unit, pos: Pt) {
  return {
    contact_id: u.id,
    side: SIDE_NAME[u.side],
    ...describeSymbol(u.sidc),
    grid: grid(pos[0], pos[1]),
    position_m: { x: Math.round(pos[0]), y: Math.round(pos[1]) },
  };
}

function zones(f: Frontline) {
  const out = f.shapes.map((sh: Shape) => {
    if (sh.type === "line") {
      return { kind: "Front line", label: sh.label || undefined, length_km: +(sh.points.slice(1).reduce((a, p, i) => a + dist(sh.points[i], p), 0) / 1000).toFixed(2), trace: thin(sh.points, 40).map((p) => grid(p[0], p[1], 3)) };
    }
    const c = centroid(sh.points);
    return {
      kind: ZONE_NAME[sh.kind] ?? sh.kind,
      label: sh.label || undefined,
      area_km2: +(polygonArea(sh.points) / 1e6).toFixed(2),
      centre: grid(c[0], c[1], 3),
      outline: thin(sh.points, 24).map((p) => grid(p[0], p[1], 3)),
    };
  });
  const area = (k: string) => +(f.shapes.filter((s) => s.type === "zone" && s.kind === k).reduce((a, s) => a + polygonArea(s.points), 0) / 1e6).toFixed(2);
  return { totals_km2: { blufor_held: area("friend"), redfor_held: area("hostile"), contested: area("contested") }, shapes: out };
}

const FOG_NOTE =
  "You see your own side, and any side allied with it in this operation, in full. Other sides appear only as contacts: where a unit is and " +
  "what kind and size of unit it looks like. Their names, strength, losses, vehicles, orders and SITREPs are not available to you. " +
  "Plan with that uncertainty, as a real commander would.";

// ---- server ----

function buildServer(): McpServer {
  const server = new McpServer(
    { name: "arma-campaign-c2", version: "1.0.0" },
    {
      instructions:
        "Two toolsets. The commander tools (no prefix) command one side of an Arma campaign operation: start with list_operations, " +
        "then get_operation_brief for your side. The zeus_ tools are the Zeus / admin toolset: no side and no fog of war, they see " +
        "everything and create, edit and delete operations, units, vehicles, templates, snapshots and SITREPs; start with zeus_get_operation. " +
        "Every zeus_delete_ / zeus_remove_ tool is permanent and cannot be undone: only use one when the user asked for that deletion. " +
        "If you are playing a commander, do not use the zeus_ tools unless the user tells you to. " +
        "Positions are Arma world meters (x east, y north) and grid references (4+4 digits = 10 m; 3+3 = 100 m). " +
        "A snapshot is the state of the battle at one moment: frontline zones, where every unit was, and each side's SITREP. " +
        "Key points are important places with an official controller (BLUFOR, REDFOR, GREENFOR or contested) per snapshot; a side's victory points are " +
        "the sum over the points it controls at that snapshot, and contested points score for nobody. " +
        "Strength and loss figures are the current totals, not per snapshot. " +
        "Some older snapshots have unit_positions_recorded: false; treat unit locations in those as unknown. " +
        "The fog-of-war rule below applies to the commander tools: " +
        FOG_NOTE,
    },
  );

  registerZeusTools(server);

  server.registerTool(
    "list_operations",
    { title: "List operations", description: "All operations: id, name, map, unit and snapshot counts.", annotations: { readOnlyHint: true } },
    async () => json((await d.listOperations()).map((o) => ({ operation_id: o.id, name: o.name, map_id: o.map_id, units: o.unit_count, snapshots: o.snapshot_count }))),
  );

  server.registerTool(
    "get_operation_brief",
    {
      title: "Operation brief",
      description:
        "Start here. The operation background (the Zeus team's write-up: situation, forces, objectives, rules), the map, " +
        "the snapshot timeline, your side's overall strength and losses, the key points with who controls them and each side's victory points, and how many contacts of each other side are on the map now.",
      inputSchema: { operation_id: opArg, side: sideArg },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side }) => {
      const o = await load(operation_id);
      const v = perspective(o, side);
      const me = v.me;
      const latest = o.frontlines.at(-1);
      const contactsBySide: Record<string, number> = {};
      if (latest && recorded(latest)) {
        for (const u of o.units) if (v.other(u) && at(latest, u)) contactsBySide[SIDE_NAME[u.side]] = (contactsBySide[SIDE_NAME[u.side]] ?? 0) + 1;
      }
      const firstRecorded = o.frontlines.find(recorded);
      return json({
        operation: { operation_id: o.op.id, name: o.op.name, map_id: o.op.map_id },
        you_command: SIDE_NAME[me],
        allied_sides: v.allyNames,
        fog_of_war: FOG_NOTE,
        background: o.op.situation ? { author: o.op.situation_author || undefined, updated_at: o.op.situation_updated_at, text: o.op.situation } : "No background written yet.",
        your_strength: strength(sideTotals(o, me)),
        your_formations: (o.tree.children.get(null) ?? []).filter((u) => u.side === me).map((u) => ({ unit_id: u.id, name: u.name, ...describeSymbol(u.sidc) })),
        allied_strength: Object.fromEntries([...v.allies].map((a) => [SIDE_NAME[a], strength(sideTotals(o, a))])),
        allied_formations: (o.tree.children.get(null) ?? []).filter(v.allied).map((u) => ({ unit_id: u.id, side: SIDE_NAME[u.side], name: u.name, ...describeSymbol(u.sidc) })),
        snapshots: {
          count: o.frontlines.length,
          first: o.frontlines[0] ? snapLabel(o.frontlines[0]) : null,
          latest: latest ? snapLabel(latest) : null,
          unit_positions_recorded_from: firstRecorded ? snapLabel(firstRecorded) : null,
        },
        contacts_on_map_now: latest && !recorded(latest) ? NOT_RECORDED : contactsBySide,
        frontline_now: latest ? zones(latest).totals_km2 : null,
        key_points_now: keyPoints(o.points, latest),
      });
    },
  );

  server.registerTool(
    "list_snapshots",
    {
      title: "List snapshots",
      description:
        "The snapshot timeline, oldest first: id, label, time, whether unit positions were recorded, whether your side filed a SITREP, " +
        "how many of your units and how many contacts were on the map.",
      inputSchema: { operation_id: opArg, side: sideArg },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side }) => {
      const o = await load(operation_id);
      const v = perspective(o, side);
      return json(
        o.frontlines.map((f) => ({
          ...snapLabel(f),
          unit_positions_recorded: recorded(f),
          your_sitrep_filed: o.sitreps.some((r) => r.frontline_id === f.id && r.side === v.me),
          your_units_on_map: recorded(f) ? o.units.filter((u) => v.own(u) && at(f, u)).length : null,
          contacts_on_map: recorded(f) ? o.units.filter((u) => v.other(u) && at(f, u)).length : null,
        })),
      );
    },
  );

  server.registerTool(
    "get_snapshot",
    {
      title: "Snapshot (situation map)",
      description:
        "The battle at one moment: frontline zones and front line, key points with who controls them and victory points, every one of your units (and allied units) on the map with its grid and strength, " +
        "your units held off the map, observed enemy and other contacts, and your side's SITREP for this snapshot. Defaults to the latest. " +
        "For snapshots whose unit positions were not recorded, units are listed without locations and contacts are omitted.",
      inputSchema: { operation_id: opArg, side: sideArg, snapshot_id: snapArg },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side, snapshot_id }) => {
      const o = await load(operation_id);
      const v = perspective(o, side);
      const f = pickSnapshot(o, snapshot_id);
      const mine = o.units.filter(v.own);
      const sitrep = o.sitreps.find((r) => r.frontline_id === f.id && r.side === v.me);
      const base = {
        snapshot: snapLabel(f),
        is_latest: f.id === o.frontlines.at(-1)!.id,
        unit_positions_recorded: recorded(f),
        frontline: zones(f),
        key_points: keyPoints(o.points, f),
      };
      const report = sitrep ? { author: sitrep.author || undefined, updated_at: sitrep.updated_at, text: sitrep.body } : null;
      if (!recorded(f)) {
        return json({
          ...base,
          note: NOT_RECORDED,
          your_units: mine.map((u) => ownUnitBrief(o, u, undefined)),
          allied_units: o.units.filter(v.allied).map((u) => allyUnitBrief(o, u, undefined)),
          your_sitrep: report,
        });
      }
      return json({
        ...base,
        your_units_on_map: mine.filter((u) => at(f, u)).map((u) => ownUnitBrief(o, u, at(f, u))),
        your_units_off_map: mine.filter((u) => !at(f, u)).map((u) => ({ unit_id: u.id, name: u.name, ...describeSymbol(u.sidc) })),
        allied_units_on_map: o.units.filter((u) => v.allied(u) && at(f, u)).map((u) => allyUnitBrief(o, u, at(f, u))),
        contacts: o.units.filter((u) => v.other(u) && at(f, u)).map((u) => contact(u, at(f, u)!)),
        your_sitrep: report,
      });
    },
  );

  server.registerTool(
    "compare_snapshots",
    {
      title: "What changed between snapshots",
      description:
        "Changes from one snapshot to another: territory gained or lost, key points that changed hands, which of your units moved (how far, which way) or came on or off the map, " +
        "and which contacts appeared, disappeared or moved. Defaults to the previous snapshot compared with the latest. " +
        "Unit changes are left out when either snapshot's unit positions were not recorded.",
      inputSchema: {
        operation_id: opArg,
        side: sideArg,
        from_snapshot_id: z.number().int().optional().describe("Earlier snapshot. Omit for the one before `to_snapshot_id`."),
        to_snapshot_id: z.number().int().optional().describe("Later snapshot. Omit for the latest."),
        min_move_m: z.number().optional().describe("Ignore moves shorter than this many meters (default 50)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side, from_snapshot_id, to_snapshot_id, min_move_m }) => {
      const o = await load(operation_id);
      const v = perspective(o, side);
      const to = pickSnapshot(o, to_snapshot_id);
      const toIdx = o.frontlines.findIndex((f) => f.id === to.id);
      const from = from_snapshot_id !== undefined ? pickSnapshot(o, from_snapshot_id) : o.frontlines[toIdx - 1];
      if (!from) throw new Error("There is no earlier snapshot to compare with.");
      const minMove = min_move_m ?? 50;
      const za = zones(from).totals_km2;
      const zb = zones(to).totals_km2;
      const change = (u: Unit) => {
        const a = at(from, u);
        const b = at(to, u);
        if (a && b) {
          const m = dist(a, b);
          if (m < minMove) return null;
          const az = azimuth(a, b);
          return { change: "moved", distance_m: Math.round(m), heading_deg: Math.round(az), heading: compass(az), from: grid(a[0], a[1]), to: grid(b[0], b[1]) };
        }
        if (b) return { change: "appeared", at: grid(b[0], b[1]) };
        if (a) return { change: "gone from map", last_seen: grid(a[0], a[1]) };
        return null;
      };
      const delta = (k: keyof typeof za) => +(zb[k] - za[k]).toFixed(2);
      const territory = { before: za, after: zb, change: { blufor_held: delta("blufor_held"), redfor_held: delta("redfor_held"), contested: delta("contested") } };
      const before = new Map(pointsAt(o.points, from).map((p) => [p.id, p.control]));
      const key_points = {
        victory_points: { before: keyPoints(o.points, from).victory_points, after: keyPoints(o.points, to).victory_points },
        changed_control: pointsAt(o.points, to)
          .filter((p) => before.get(p.id) !== p.control)
          .map((p) => ({ point_id: p.id, name: p.name, victory_points: p.vp, from: CONTROL_NAME[before.get(p.id)!], to: CONTROL_NAME[p.control] })),
      };
      if (!recorded(from) || !recorded(to)) {
        const missing = [from, to].filter((f) => !recorded(f)).map((f) => f.id);
        return json({ from: snapLabel(from), to: snapLabel(to), territory_km2: territory, key_points, units: `Not compared: unit positions were not recorded for snapshot ${missing.join(" and ")}.` });
      }
      const named = (u: Unit) => {
        const c = change(u);
        return c ? [{ unit_id: u.id, name: u.name, ...c }] : [];
      };
      const theirs = o.units.filter(v.other).flatMap((u) => {
        const c = change(u);
        return c ? [{ contact_id: u.id, side: SIDE_NAME[u.side], ...describeSymbol(u.sidc), ...c }] : [];
      });
      return json({
        from: snapLabel(from),
        to: snapLabel(to),
        territory_km2: territory,
        key_points,
        your_units: o.units.filter(v.own).flatMap(named),
        allied_units: o.units.filter(v.allied).flatMap((u) => named(u).map((c) => ({ side: SIDE_NAME[u.side], ...c }))),
        contacts: theirs,
      });
    },
  );

  server.registerTool(
    "get_orbat",
    {
      title: "Your ORBAT",
      description:
        "Your side's full order of battle as a tree: every unit with its type, size, personnel (active / wounded / KIA / MIA) and vehicles, " +
        "rolled up through its subordinates, plus Zeus notes. Figures are current totals.",
      inputSchema: {
        operation_id: opArg,
        side: sideArg,
        include_vehicles: z.boolean().optional().describe("List vehicles by type for each unit (default false: totals only)."),
        include_allies: z.boolean().optional().describe("Also list allied sides' formations (default false)."),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side, include_vehicles, include_allies }) => {
      const o = await load(operation_id);
      const v = perspective(o, side);
      const me = v.me;
      const node = (u: Unit): unknown => ({
        unit_id: u.id,
        name: u.name,
        designation: u.designation || undefined,
        ...describeSymbol(u.sidc),
        strength: strength(o.tree.rolled.get(u.id)!),
        vehicles: include_vehicles ? vehicleRows(o, u.id) : undefined,
        notes: u.notes || undefined,
        subordinates: (o.tree.children.get(u.id) ?? []).map(node),
      });
      const roots = o.tree.children.get(null) ?? [];
      return json({
        side: SIDE_NAME[me],
        totals: strength(sideTotals(o, me)),
        formations: roots.filter(v.own).map(node),
        allies: include_allies
          ? [...v.allies].map((a) => ({ side: SIDE_NAME[a], totals: strength(sideTotals(o, a)), formations: roots.filter((u) => u.side === a).map(node) }))
          : v.allies.size ? `Allied: ${v.allyNames.join(", ")}. Pass include_allies: true to list their formations.` : undefined,
      });
    },
  );

  server.registerTool(
    "get_unit",
    {
      title: "One of your (or an allied) unit",
      description:
        "Full detail on one of your units or an allied side's unit: type, chain of command, subordinates, personnel and vehicles by type " +
        "(own and including subordinates), Zeus notes, and its position in every snapshot. Enemy units are not available.",
      inputSchema: { operation_id: opArg, side: sideArg, unit_id: z.number().int().describe("Unit id from get_snapshot or get_orbat.") },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side, unit_id }) => {
      const o = await load(operation_id);
      const v = perspective(o, side);
      const u = o.units.find((x) => x.id === unit_id);
      if (!u) throw new Error(`No unit ${unit_id} in this operation.`);
      if (v.other(u)) throw new Error(`Unit ${unit_id} is not yours or an ally's. Other sides' units are only visible as contacts in get_snapshot.`);
      const chain: { unit_id: number; name: string }[] = [];
      for (let p = o.units.find((x) => x.id === u.parent_id); p; p = o.units.find((x) => x.id === p!.parent_id)) chain.push({ unit_id: p.id, name: p.name });
      const own = o.tree.own.get(u.id)!;
      return json({
        unit_id: u.id,
        side: SIDE_NAME[u.side],
        name: u.name,
        designation: u.designation || undefined,
        ...describeSymbol(u.sidc),
        chain_of_command: chain,
        subordinates: (o.tree.children.get(u.id) ?? []).map((c) => ({ unit_id: c.id, name: c.name, ...describeSymbol(c.sidc) })),
        strength_own: strength(own),
        strength_with_subordinates: strength(o.tree.rolled.get(u.id)!),
        vehicles_with_subordinates: vehicleRows(o, u.id),
        notes: u.notes || undefined,
        positions: o.frontlines.map((f) => {
          const p = at(f, u);
          return { ...snapLabel(f), grid: !recorded(f) ? "not recorded" : p ? grid(p[0], p[1]) : "off map" };
        }),
        subordinate_count_all_levels: descendantIds(o.tree, u.id).length,
      });
    },
  );

  server.registerTool(
    "get_sitreps",
    {
      title: "Your SITREP history",
      description: "Your side's SITREPs, newest first, with the snapshot each belongs to. Other sides' SITREPs are not available.",
      inputSchema: { operation_id: opArg, side: sideArg, limit: z.number().int().min(1).max(50).optional().describe("How many (default 5).") },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side, limit }) => {
      const o = await load(operation_id);
      const me = SIDE_DB[side];
      const byId = new Map(o.frontlines.map((f) => [f.id, f]));
      return json(
        o.sitreps
          .filter((r) => r.side === me && byId.has(r.frontline_id))
          .sort((a, b) => o.frontlines.indexOf(byId.get(b.frontline_id)!) - o.frontlines.indexOf(byId.get(a.frontline_id)!))
          .slice(0, limit ?? 5)
          .map((r) => ({ ...snapLabel(byId.get(r.frontline_id)!), author: r.author || undefined, updated_at: r.updated_at, text: r.body })),
      );
    },
  );

  server.registerTool(
    "view_map",
    {
      title: "View the map",
      description:
        "An image of part of the operation's map, north up, with the grid (labelled in 3-digit, 100 m grid numbers), " +
        "the frontline zones (blue BLUFOR-held, red REDFOR-held, orange contested), key points (with a bar on top; colour shows who controls them) and unit markers: your own and allied units " +
        "labelled with their designation, other sides' contacts labelled with what their symbol shows. Use it to read terrain " +
        "before planning: towns and their names, roads, rivers and bridges, woods, open ground and high ground (topo layer), " +
        "or what the ground actually looks like (aerial layer). Give centre + size_m or two corners (from, to); with neither " +
        "it shows the whole map. Defaults to the latest snapshot.",
      inputSchema: { operation_id: opArg, side: sideArg, snapshot_id: snapArg, ...viewArgs },
      annotations: { readOnlyHint: true },
    },
    async ({ operation_id, side, snapshot_id, ...view }) => {
      const o = await load(operation_id);
      const v = perspective(o, side);
      const map = getMap(o.op.map_id as string);
      const box = resolveBox(map, view);
      const f = o.frontlines.length ? pickSnapshot(o, snapshot_id) : undefined;
      const markers: Marker[] = [];
      if (f && view.show_units !== false && recorded(f)) {
        for (const u of o.units) {
          const p = at(f, u);
          if (!p) continue;
          const sym = describeSymbol(u.sidc);
          const full = v.own(u) || v.allied(u);
          markers.push({ at: p, side: u.side, hq: sym.marker === "Headquarters", label: full ? u.designation || u.name : contactLabel(sym) });
        }
      }
      const shapes = f && view.show_zones !== false ? f.shapes : [];
      const layer = view.layer ?? "topo";
      const r = await renderMap({ map, box, layer, shapes, points: view.show_points === false ? [] : pointsAt(o.points, f), markers, getTile }).catch((e) => {
        throw new Error(`${e instanceof Error ? e.message : e}. ${tileSourceStatus()}`);
      });
      return imageResult(r.image, {
        map: map.name,
        snapshot: f ? snapLabel(f) : null,
        layer,
        south_west: grid(box.x0, box.y0),
        north_east: grid(box.x1, box.y1),
        image_px: [r.width, r.height],
        meters_per_pixel: r.meters_per_pixel,
        units_drawn: markers.filter((m) => m.at[0] >= box.x0 && m.at[0] <= box.x1 && m.at[1] >= box.y0 && m.at[1] <= box.y1).length,
        unit_positions: f && !recorded(f) ? NOT_RECORDED : undefined,
        missing_tiles: r.missing_tiles || undefined,
      });
    },
  );

  server.registerTool(
    "measure",
    {
      title: "Distance and bearing",
      description: "Distance and grid bearing (degrees and mils) between two points, each given as a grid reference or \"x, y\" meters.",
      inputSchema: { from: z.string().describe('e.g. "0624 0689", "062068" or "6243, 6892"'), to: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ from, to }) => {
      const a = parsePoint(from);
      const b = parsePoint(to);
      const az = azimuth(a, b);
      return json({ distance_m: Math.round(dist(a, b)), bearing_deg: +az.toFixed(1), bearing_mils: Math.round((az * 6400) / 360) % 6400, heading: compass(az), from: grid(a[0], a[1]), to: grid(b[0], b[1]) });
    },
  );

  server.registerTool(
    "file_sitrep",
    {
      title: "File your SITREP",
      description:
        "Write your side's SITREP for a snapshot (default the latest), shown to players in the app. Use markdown-style headings: " +
        "## Situation, ## Enemy, ## Friendly, ## Losses, ## Intent / next session. Fails if your side already has one for that snapshot unless overwrite is true.",
      inputSchema: {
        operation_id: opArg,
        side: sideArg,
        snapshot_id: snapArg,
        author: z.string().describe("Your callsign or name, shown on the report."),
        body: z.string().min(1).describe("The report."),
        overwrite: z.boolean().optional().describe("Replace an existing SITREP for this snapshot."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ operation_id, side, snapshot_id, author, body, overwrite }) => {
      const o = await load(operation_id);
      const me = SIDE_DB[side];
      const f = pickSnapshot(o, snapshot_id);
      const existing = o.sitreps.find((r) => r.frontline_id === f.id && r.side === me);
      if (existing && !overwrite) {
        throw new Error(`${SIDE_NAME[me]} already has a SITREP for snapshot ${f.id} (by ${existing.author || "unknown"}). Pass overwrite: true to replace it.`);
      }
      await d.setSitrep(f.id, me, { author, body });
      return json({ saved: true, ...snapLabel(f), side: SIDE_NAME[me], replaced_existing: !!existing });
    },
  );

  return server;
}

function vehicleRows(o: OpData, unitId: number) {
  return rolledVehicles(o.tree, unitId, o.unitVehicles, o.vehicleTypes).map((r) => ({
    type: r.type.name,
    category: r.type.category,
    operational: r.operational,
    damaged: r.damaged,
    destroyed: r.destroyed,
    abandoned: r.abandoned,
    captured: r.captured,
  }));
}

/** Stateless Streamable HTTP: a fresh server and transport per request. */
export async function handleMcp(req: IncomingMessage, res: ServerResponse, body: unknown) {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}
