import pg from "pg";

// Hosted Postgres (shared with other apps); everything of ours lives in the "arma" schema.
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) throw new Error("DATABASE_URL is not set (see .env.example)");
const SCHEMA = process.env.DB_SCHEMA ?? "arma";
if (!/^[a-z_][a-z0-9_]*$/.test(SCHEMA)) throw new Error("bad DB_SCHEMA");

// search_path is set in the startup packet, so every pooled connection sees our schema first.
const pool = new pg.Pool({ connectionString: DATABASE_URL, options: `-c search_path=${SCHEMA}`, max: 5, idleTimeoutMillis: 30_000 });
pool.on("error", (e) => console.error("pg pool error", e));

export type Row = Record<string, unknown>;

type Queryable = Pick<pg.Pool | pg.PoolClient, "query">;

/** SQLite-style `?` placeholders become `$1, $2, ...`. */
const toPg = (sql: string) => {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
};
const all = async (sql: string, params: unknown[] = [], c: Queryable = pool) => (await c.query(toPg(sql), params)).rows as Row[];
const one = async (sql: string, params: unknown[] = [], c: Queryable = pool) => (await all(sql, params, c))[0] as Row | undefined;
const run = async (sql: string, params: unknown[] = [], c: Queryable = pool) => void (await c.query(toPg(sql), params));

async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    const out = await fn(c);
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

// Timestamps stay as UTC text "YYYY-MM-DD HH:MM:SS", the format the client parses.
const NOW = "to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')";
const SIDE_CHECK = "CHECK (side IN ('friend','hostile','neutral','unknown'))";

export async function init() {
  const c = await pool.connect();
  try {
    await c.query(`CREATE SCHEMA IF NOT EXISTS ${SCHEMA}`);
    await c.query(`SET search_path TO ${SCHEMA}`);
    await c.query(`
CREATE TABLE IF NOT EXISTS operations (
  id                   SERIAL PRIMARY KEY,
  name                 TEXT NOT NULL,
  map_id               TEXT NOT NULL DEFAULT 'vt7',
  created_at           TEXT NOT NULL DEFAULT ${NOW},
  situation            TEXT NOT NULL DEFAULT '',
  situation_author     TEXT NOT NULL DEFAULT '',
  situation_updated_at TEXT
);
CREATE TABLE IF NOT EXISTS units (
  id            SERIAL PRIMARY KEY,
  operation_id  INTEGER REFERENCES operations(id) ON DELETE CASCADE,
  parent_id     INTEGER REFERENCES units(id) ON DELETE CASCADE,
  side          TEXT    NOT NULL ${SIDE_CHECK},
  name          TEXT    NOT NULL,
  designation   TEXT    NOT NULL DEFAULT '',
  sidc          TEXT    NOT NULL,
  x             DOUBLE PRECISION,
  y             DOUBLE PRECISION,
  pers_active   INTEGER NOT NULL DEFAULT 0,
  pers_wounded  INTEGER NOT NULL DEFAULT 0,
  pers_kia      INTEGER NOT NULL DEFAULT 0,
  pers_mia      INTEGER NOT NULL DEFAULT 0,
  notes         TEXT    NOT NULL DEFAULT '',
  sort          INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS units_operation ON units(operation_id);
CREATE INDEX IF NOT EXISTS units_parent ON units(parent_id);
CREATE TABLE IF NOT EXISTS vehicle_types (
  id        SERIAL PRIMARY KEY,
  name      TEXT NOT NULL UNIQUE,
  category  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS unit_vehicles (
  unit_id         INTEGER NOT NULL REFERENCES units(id) ON DELETE CASCADE,
  vehicle_type_id INTEGER NOT NULL REFERENCES vehicle_types(id) ON DELETE CASCADE,
  operational     INTEGER NOT NULL DEFAULT 0,
  damaged         INTEGER NOT NULL DEFAULT 0,
  destroyed       INTEGER NOT NULL DEFAULT 0,
  abandoned       INTEGER NOT NULL DEFAULT 0,
  captured        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (unit_id, vehicle_type_id)
);
-- positions: unit positions in this snapshot, as {unitId: [x, y]}; a unit missing from the map is off the map.
CREATE TABLE IF NOT EXISTS frontlines (
  id           SERIAL PRIMARY KEY,
  operation_id INTEGER REFERENCES operations(id) ON DELETE CASCADE,
  label        TEXT NOT NULL DEFAULT '',
  taken_at     TEXT NOT NULL,
  shapes       TEXT NOT NULL DEFAULT '[]',
  positions    TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS frontlines_operation ON frontlines(operation_id);
-- One optional situation report per side per frontline snapshot; a missing row means that side has not reported.
CREATE TABLE IF NOT EXISTS sitreps (
  frontline_id INTEGER NOT NULL REFERENCES frontlines(id) ON DELETE CASCADE,
  side         TEXT    NOT NULL ${SIDE_CHECK},
  author       TEXT    NOT NULL DEFAULT '',
  body         TEXT    NOT NULL DEFAULT '',
  updated_at   TEXT    NOT NULL DEFAULT ${NOW},
  PRIMARY KEY (frontline_id, side)
);
-- Reusable ORBAT subtrees, shared across operations like the vehicle library. "tree" is a TemplateNode (JSON).
CREATE TABLE IF NOT EXISTS unit_templates (
  id         SERIAL PRIMARY KEY,
  name       TEXT NOT NULL,
  side       TEXT NOT NULL ${SIDE_CHECK},
  tree       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ${NOW}
);
-- Added after launch.
-- alliances: allied side pairs, e.g. [["friend","neutral"]]; an allied side's units are shown in full to its partners.
ALTER TABLE operations ADD COLUMN IF NOT EXISTS alliances TEXT NOT NULL DEFAULT '[]';
-- false for snapshots whose unit positions were filled in afterwards rather than recorded at the time.
ALTER TABLE frontlines ADD COLUMN IF NOT EXISTS positions_recorded BOOLEAN NOT NULL DEFAULT TRUE;
`);
  } finally {
    c.release();
  }
}

export const SIDES = ["friend", "hostile", "neutral", "unknown"] as const;
export const VEHICLE_CATEGORIES = [
  "wheeled", "tracked", "rotary", "fixed-wing", "naval", "static", "other",
] as const;

const UNIT_FIELDS = [
  "parent_id", "side", "name", "designation", "sidc", "x", "y",
  "pers_active", "pers_wounded", "pers_kia", "pers_mia", "notes", "sort",
] as const;

const parseOperation = (r: Row | undefined) => r && { ...r, alliances: JSON.parse((r.alliances as string) || "[]") };

export async function listOperations() {
  return (await all(
    `SELECT o.*,
       (SELECT COUNT(*)::int FROM units u WHERE u.operation_id = o.id) AS unit_count,
       (SELECT COUNT(*)::int FROM frontlines f WHERE f.operation_id = o.id) AS snapshot_count
     FROM operations o ORDER BY o.id`,
  )).map(parseOperation);
}

const getOperation = async (id: number) => parseOperation(await one("SELECT * FROM operations WHERE id = ?", [id]));

export async function createOperation(b: Row) {
  const name = String(b.name ?? "").trim();
  if (!name) throw new Error("name required");
  return parseOperation(await one("INSERT INTO operations (name, map_id) VALUES (?, ?) RETURNING *", [name, String(b.map_id ?? "vt7")]));
}

export async function updateOperation(id: number, b: Row) {
  if (typeof b.name === "string" && b.name.trim()) await run("UPDATE operations SET name = ? WHERE id = ?", [b.name.trim(), id]);
  if (Array.isArray(b.alliances)) {
    const pairs = b.alliances.map((p) => {
      if (!Array.isArray(p) || p.length !== 2 || p[0] === p[1] || !p.every((x) => (SIDES as readonly unknown[]).includes(x))) {
        throw new Error("alliances must be pairs of two different sides");
      }
      return [...p].sort() as string[];
    });
    const unique = [...new Map(pairs.map((p) => [p.join("+"), p])).values()];
    await run("UPDATE operations SET alliances = ? WHERE id = ?", [JSON.stringify(unique), id]);
  }
  if (typeof b.situation === "string") {
    const has = b.situation.trim() !== "";
    await run(
      `UPDATE operations SET situation = ?, situation_author = ?, situation_updated_at = ${has ? NOW : "NULL"} WHERE id = ?`,
      [has ? b.situation : "", has ? String(b.situation_author ?? "").trim() : "", id],
    );
  }
  return getOperation(id);
}

// Cascades to the operation's units (and their vehicle counts) and frontline snapshots. The vehicle library is shared.
export async function deleteOperation(id: number) {
  await run("DELETE FROM operations WHERE id = ?", [id]);
}

export async function snapshot(operationId: number) {
  if (!(await getOperation(operationId))) throw new Error("unknown operation");
  const [units, vehicleTypes, unitVehicles, frontlines, sitreps, templates] = await Promise.all([
    all("SELECT * FROM units WHERE operation_id = ? ORDER BY sort, id", [operationId]),
    all(`SELECT * FROM vehicle_types ORDER BY category COLLATE "C", name COLLATE "C"`),
    all("SELECT uv.* FROM unit_vehicles uv JOIN units u ON u.id = uv.unit_id WHERE u.operation_id = ? ORDER BY uv.unit_id, uv.vehicle_type_id", [operationId]),
    all(`SELECT * FROM frontlines WHERE operation_id = ? ORDER BY taken_at COLLATE "C", id`, [operationId]),
    all("SELECT s.* FROM sitreps s JOIN frontlines f ON f.id = s.frontline_id WHERE f.operation_id = ?", [operationId]),
    listTemplates(),
  ]);
  return { units, vehicleTypes, unitVehicles, frontlines: frontlines.map(parseFrontline), sitreps, templates };
}

export async function createUnit(operationId: number, b: Row) {
  const cols = ["operation_id", ...UNIT_FIELDS.filter((f) => b[f] !== undefined)];
  return one(
    `INSERT INTO units (${cols.join(",")}) VALUES (${cols.map(() => "?").join(",")}) RETURNING *`,
    [operationId, ...cols.slice(1).map((c) => b[c])],
  );
}

export async function updateUnit(id: number, b: Row) {
  return tx(async (c) => {
    if (b.parent_id !== undefined && b.parent_id !== null) await checkReparent(c, id, Number(b.parent_id));
    const cols = UNIT_FIELDS.filter((f) => b[f] !== undefined);
    if (cols.length) {
      await run(`UPDATE units SET ${cols.map((col) => `${col} = ?`).join(",")} WHERE id = ?`, [...cols.map((col) => b[col]), id], c);
    }
    // A side change cascades to the whole subtree so a formation never mixes affiliations.
    if (typeof b.side === "string") {
      await run(
        `WITH RECURSIVE sub(id) AS (SELECT ?::int UNION ALL SELECT u.id FROM units u JOIN sub ON u.parent_id = sub.id)
         UPDATE units SET side = ?, sidc = substr(sidc,1,3) || ?::text || substr(sidc,5) WHERE id IN (SELECT id FROM sub)`,
        [id, b.side, SIDC_DIGIT[b.side]],
        c,
      );
    }
    return one("SELECT * FROM units WHERE id = ?", [id], c);
  });
}

/** A unit may only move under a unit of the same operation and side, and never under itself or its own subordinates. */
async function checkReparent(c: Queryable, id: number, parentId: number) {
  const get = (uid: unknown) => one("SELECT id, parent_id, operation_id, side FROM units WHERE id = ?", [uid], c);
  const unit = await get(id);
  const parent = await get(parentId);
  if (!unit || !parent) throw new Error("unit not found");
  if (parent.operation_id !== unit.operation_id) throw new Error("cannot move a unit to another operation");
  if (parent.side !== unit.side) throw new Error("cannot move a unit under a unit of another side");
  for (let p: Row | undefined = parent; p; p = p.parent_id === null ? undefined : await get(p.parent_id)) {
    if (p.id === id) throw new Error("cannot move a unit under itself or its own subordinates");
  }
}

export async function deleteUnit(id: number) {
  await run("DELETE FROM units WHERE id = ?", [id]);
}

export async function createVehicleType(name: string, category: string) {
  await run("INSERT INTO vehicle_types (name, category) VALUES (?, ?) ON CONFLICT (name) DO NOTHING", [name, category]);
  return one("SELECT * FROM vehicle_types WHERE name = ?", [name]);
}

export async function updateVehicleType(id: number, b: Row) {
  if (typeof b.name === "string") await run("UPDATE vehicle_types SET name = ? WHERE id = ?", [b.name, id]);
  if (typeof b.category === "string") await run("UPDATE vehicle_types SET category = ? WHERE id = ?", [b.category, id]);
  return one("SELECT * FROM vehicle_types WHERE id = ?", [id]);
}

export async function deleteVehicleType(id: number) {
  await run("DELETE FROM vehicle_types WHERE id = ?", [id]);
}

const VEHICLE_STATUSES = ["operational", "damaged", "destroyed", "abandoned", "captured"] as const;

export function setUnitVehicle(unitId: number, typeId: number, b: Row) {
  return one(
    `INSERT INTO unit_vehicles (unit_id, vehicle_type_id, ${VEHICLE_STATUSES.join(", ")}) VALUES (?,?,?,?,?,?,?)
     ON CONFLICT (unit_id, vehicle_type_id) DO UPDATE SET
       ${VEHICLE_STATUSES.map((c) => `${c} = excluded.${c}`).join(", ")}
     RETURNING *`,
    [unitId, typeId, ...VEHICLE_STATUSES.map((c) => Number(b[c] ?? 0))],
  );
}

export async function removeUnitVehicle(unitId: number, typeId: number) {
  await run("DELETE FROM unit_vehicles WHERE unit_id = ? AND vehicle_type_id = ?", [unitId, typeId]);
}

/** A template is a unit subtree at full strength: every casualty counts as active, every vehicle as operational. */
interface TemplateNode {
  name: string;
  designation: string;
  sidc: string;
  personnel: number;
  notes: string;
  vehicles: { vehicle_type_id: number; count: number }[];
  children: TemplateNode[];
}

const SIDC_DIGIT: Record<string, string> = { friend: "3", hostile: "6", neutral: "4", unknown: "1" };

export async function listTemplates() {
  return (await all(`SELECT * FROM unit_templates ORDER BY name COLLATE "C", id`)).map((r) => {
    const tree = JSON.parse(r.tree as string) as TemplateNode;
    const count = (n: TemplateNode): number => 1 + n.children.reduce((a, c) => a + count(c), 0);
    return { id: r.id, name: r.name, side: r.side, created_at: r.created_at, unit_count: count(tree) };
  });
}

export async function createTemplate(unitId: number, b: Row) {
  const root = await one("SELECT * FROM units WHERE id = ?", [unitId]);
  if (!root) throw new Error("unknown unit");
  const capture = async (u: Row): Promise<TemplateNode> => {
    const [vehicles, kids] = await Promise.all([
      all("SELECT * FROM unit_vehicles WHERE unit_id = ? ORDER BY vehicle_type_id", [u.id]),
      all("SELECT * FROM units WHERE parent_id = ? ORDER BY sort, id", [u.id]),
    ]);
    return {
      name: u.name as string,
      designation: u.designation as string,
      sidc: u.sidc as string,
      personnel: Number(u.pers_active) + Number(u.pers_wounded) + Number(u.pers_kia) + Number(u.pers_mia),
      notes: u.notes as string,
      vehicles: vehicles
        .map((v) => ({ vehicle_type_id: Number(v.vehicle_type_id), count: VEHICLE_STATUSES.reduce((a, c) => a + Number(v[c]), 0) }))
        .filter((v) => v.count > 0),
      children: await Promise.all(kids.map(capture)),
    };
  };
  const name = String(b.name ?? "").trim() || (root.name as string);
  await run("INSERT INTO unit_templates (name, side, tree) VALUES (?, ?, ?)", [name, root.side, JSON.stringify(await capture(root))]);
  return listTemplates();
}

export async function renameTemplate(id: number, b: Row) {
  const name = String(b.name ?? "").trim();
  if (name) await run("UPDATE unit_templates SET name = ? WHERE id = ?", [name, id]);
}

export async function deleteTemplate(id: number) {
  await run("DELETE FROM unit_templates WHERE id = ?", [id]);
}

/** Builds a template's whole subtree in one transaction. The root takes the given side, parent and map position. */
export async function instantiateTemplate(operationId: number, templateId: number, b: Row) {
  const row = await one("SELECT tree FROM unit_templates WHERE id = ?", [templateId]);
  if (!row) throw new Error("unknown template");
  const side = String(b.side);
  const digit = SIDC_DIGIT[side];
  const knownTypes = new Set((await all("SELECT id FROM vehicle_types")).map((r) => Number(r.id)));
  return tx(async (c) => {
    const build = async (n: TemplateNode, parentId: unknown, sort: number, pos: [unknown, unknown]): Promise<number> => {
      const sidc = n.sidc.substring(0, 3) + digit + n.sidc.substring(4);
      const { id } = (await one(
        `INSERT INTO units (operation_id, parent_id, side, name, designation, sidc, x, y, pers_active, notes, sort)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [operationId, parentId, side, n.name, n.designation, sidc, ...pos, n.personnel, n.notes, sort],
        c,
      ))! as { id: number };
      // A vehicle type deleted from the library since the template was saved is skipped.
      for (const v of n.vehicles) {
        if (knownTypes.has(v.vehicle_type_id)) {
          await run("INSERT INTO unit_vehicles (unit_id, vehicle_type_id, operational) VALUES (?, ?, ?)", [id, v.vehicle_type_id, v.count], c);
        }
      }
      for (const [i, child] of n.children.entries()) await build(child, id, i, [null, null]);
      return id;
    };
    const tree = JSON.parse(row.tree as string) as TemplateNode;
    const rootId = await build(tree, b.parent_id ?? null, Number(b.sort ?? 0), [b.x ?? null, b.y ?? null]);
    return one("SELECT * FROM units WHERE id = ?", [rootId], c);
  });
}

function parseFrontline(r: Row) {
  return { ...r, shapes: JSON.parse(r.shapes as string), positions: JSON.parse(r.positions as string) };
}

async function currentPositions(operationId: number) {
  const rows = await all("SELECT id, x, y FROM units WHERE operation_id = ? AND x IS NOT NULL AND y IS NOT NULL", [operationId]);
  return Object.fromEntries(rows.map((u) => [u.id, [u.x, u.y]]));
}

export const getFrontline = async (id: number, c: Queryable = pool) => {
  const r = await one("SELECT * FROM frontlines WHERE id = ?", [id], c);
  return r && parseFrontline(r);
};

/**
 * New snapshot; `copy_from` clones another snapshot's shapes and unit positions so each update starts from the previous
 * one. Without it, units start where they currently are.
 */
export async function createFrontline(operationId: number, b: Row) {
  let shapes = JSON.stringify(b.shapes ?? []);
  let positions: string | undefined;
  if (b.copy_from !== undefined) {
    const src = await one("SELECT shapes, positions FROM frontlines WHERE id = ?", [Number(b.copy_from)]);
    if (src) {
      shapes = src.shapes as string;
      positions = src.positions as string;
    }
  }
  positions ??= JSON.stringify(await currentPositions(operationId));
  const r = await one(
    "INSERT INTO frontlines (operation_id, label, taken_at, shapes, positions) VALUES (?, ?, ?, ?, ?) RETURNING *",
    [operationId, String(b.label ?? ""), String(b.taken_at), shapes, positions],
  );
  return parseFrontline(r!);
}

export async function updateFrontline(id: number, b: Row) {
  return tx(async (c) => {
    if (typeof b.label === "string") await run("UPDATE frontlines SET label = ? WHERE id = ?", [b.label, id], c);
    if (typeof b.taken_at === "string") await run("UPDATE frontlines SET taken_at = ? WHERE id = ?", [b.taken_at, id], c);
    if (Array.isArray(b.shapes)) await run("UPDATE frontlines SET shapes = ? WHERE id = ?", [JSON.stringify(b.shapes), id], c);
    // Merged per unit so concurrent moves of different units don't overwrite each other; null takes a unit off the map.
    // The row lock keeps two concurrent merges from losing each other's units.
    if (b.positions && typeof b.positions === "object") {
      const row = await one("SELECT positions FROM frontlines WHERE id = ? FOR UPDATE", [id], c);
      if (row) {
        const positions = JSON.parse(row.positions as string);
        for (const [unitId, pos] of Object.entries(b.positions as Row)) {
          if (pos === null) delete positions[unitId];
          else positions[unitId] = pos;
        }
        await run("UPDATE frontlines SET positions = ? WHERE id = ?", [JSON.stringify(positions), id], c);
      }
    }
    return getFrontline(id, c);
  });
}

export async function deleteFrontline(id: number) {
  await run("DELETE FROM frontlines WHERE id = ?", [id]);
}

/** Upserts a side's SITREP for a snapshot; an empty body removes it (the side goes back to "no report"). */
export async function setSitrep(frontlineId: number, side: string, b: Row) {
  const body = String(b.body ?? "");
  if (!body.trim()) {
    await deleteSitrep(frontlineId, side);
    return undefined;
  }
  return one(
    `INSERT INTO sitreps (frontline_id, side, author, body, updated_at) VALUES (?, ?, ?, ?, ${NOW})
     ON CONFLICT (frontline_id, side) DO UPDATE SET author = excluded.author, body = excluded.body, updated_at = excluded.updated_at
     RETURNING *`,
    [frontlineId, side, String(b.author ?? "").trim(), body],
  );
}

export async function deleteSitrep(frontlineId: number, side: string) {
  await run("DELETE FROM sitreps WHERE frontline_id = ? AND side = ?", [frontlineId, side]);
}

// ---- lookups for the Zeus MCP tools ----

export const getUnit = (id: number) => one("SELECT * FROM units WHERE id = ?", [id]);
export const getUnitVehicle = (unitId: number, typeId: number) =>
  one("SELECT * FROM unit_vehicles WHERE unit_id = ? AND vehicle_type_id = ?", [unitId, typeId]);
export const listVehicleTypes = () => all(`SELECT * FROM vehicle_types ORDER BY category COLLATE "C", name COLLATE "C"`);
export const getVehicleType = (id: number) => one("SELECT * FROM vehicle_types WHERE id = ?", [id]);
export const getTemplate = (id: number) => one("SELECT id, name, side, created_at FROM unit_templates WHERE id = ?", [id]);

/** What deleting a vehicle type takes with it: the units (in every operation) that hold it. */
export const vehicleTypeUsage = (id: number) =>
  all(
    `SELECT u.operation_id, uv.unit_id, u.name AS unit_name, ${VEHICLE_STATUSES.map((c) => `uv.${c}`).join(", ")}
     FROM unit_vehicles uv JOIN units u ON u.id = uv.unit_id WHERE uv.vehicle_type_id = ? ORDER BY u.operation_id, u.id`,
    [id],
  );

export const close = () => pool.end();
