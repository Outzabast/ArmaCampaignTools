// One-time copy of the old SQLite database (data/c2.db) into the Postgres "arma" schema, keeping ids.
// Refuses to run if the Postgres tables already hold data, so it cannot overwrite the hosted campaign.
//   DATABASE_URL=... npm run migrate-sqlite [path/to/c2.db]
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { init, close } from "../server/db.ts";

const src = new DatabaseSync(process.argv[2] ?? fileURLToPath(new URL("../data/c2.db", import.meta.url)), { readOnly: true });
const SCHEMA = process.env.DB_SCHEMA ?? "arma";

// Parents before children, so foreign keys hold while inserting.
const TABLES = ["operations", "vehicle_types", "units", "unit_vehicles", "frontlines", "sitreps", "unit_templates"];
const SERIAL = ["operations", "vehicle_types", "units", "frontlines", "unit_templates"];

await init();
const c = new pg.Client({ connectionString: process.env.DATABASE_URL });
await c.connect();
await c.query(`SET search_path TO ${SCHEMA}`);
try {
  for (const t of TABLES) {
    const { rows } = await c.query(`SELECT COUNT(*)::int AS n FROM ${t}`);
    if (rows[0].n > 0) throw new Error(`${SCHEMA}.${t} already has ${rows[0].n} rows; not migrating`);
  }
  await c.query("BEGIN");
  for (const t of TABLES) {
    let rows = src.prepare(`SELECT * FROM ${t}`).all() as Record<string, unknown>[];
    // Units reference other units: insert each only after its parent.
    if (t === "units") {
      const done = new Set<unknown>();
      const ordered: typeof rows = [];
      while (ordered.length < rows.length) {
        const next = rows.filter((r) => !done.has(r.id) && (r.parent_id === null || done.has(r.parent_id)));
        if (!next.length) throw new Error("units: parent cycle or missing parent");
        for (const r of next) (ordered.push(r), done.add(r.id));
      }
      rows = ordered;
    }
    for (const r of rows) {
      const cols = Object.keys(r);
      await c.query(
        `INSERT INTO ${t} (${cols.join(",")}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(",")})`,
        cols.map((k) => r[k]),
      );
    }
    if (SERIAL.includes(t)) {
      await c.query(`SELECT setval(pg_get_serial_sequence('${SCHEMA}.${t}', 'id'), COALESCE((SELECT MAX(id) FROM ${t}), 0) + 1, false)`);
    }
    console.log(`${t}: ${rows.length}`);
  }
  await c.query("COMMIT");
} catch (e) {
  await c.query("ROLLBACK").catch(() => {});
  throw e;
} finally {
  await c.end();
  await close();
}
