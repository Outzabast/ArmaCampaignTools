import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import * as d from "./db.ts";
import { handleMcp } from "./mcp.ts";

const PORT = Number(process.env.PORT ?? 3001);
// Local dev binds to loopback; the container sets HOST=0.0.0.0.
const HOST = process.env.HOST ?? "127.0.0.1";
// The built client (vite build). In dev Vite serves it instead and proxies /api here.
const DIST = fileURLToPath(new URL("../dist/", import.meta.url));

async function readJson(req: IncomingMessage): Promise<d.Row> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
}

function send(res: ServerResponse, status: number, body?: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(body === undefined ? "" : JSON.stringify(body));
}

type Handler = (m: RegExpMatchArray, body: d.Row) => unknown | Promise<unknown>;
const routes: [string, RegExp, Handler][] = [];
const route = (method: string, path: string, h: Handler) =>
  routes.push([method, new RegExp(`^${path.replace(/:(\w+)/g, "(?<$1>[^/]+)")}$`), h]);

route("GET", "/api/operations", () => d.listOperations());
route("POST", "/api/operations", (_, b) => d.createOperation(b));
route("PATCH", "/api/operations/:id", (m, b) => d.updateOperation(Number(m.groups!.id), b));
route("DELETE", "/api/operations/:id", (m) => d.deleteOperation(Number(m.groups!.id)));
route("GET", "/api/operations/:id/state", (m) => d.snapshot(Number(m.groups!.id)));

route("POST", "/api/operations/:id/units", (m, b) => {
  if (!(d.SIDES as readonly string[]).includes(b.side as string)) throw new Error("bad side");
  if (b.template_id !== undefined) return d.instantiateTemplate(Number(m.groups!.id), Number(b.template_id), b);
  return d.createUnit(Number(m.groups!.id), b);
});
route("PATCH", "/api/units/:id", (m, b) => d.updateUnit(Number(m.groups!.id), b));
route("DELETE", "/api/units/:id", (m) => d.deleteUnit(Number(m.groups!.id)));

route("POST", "/api/units/:id/template", (m, b) => d.createTemplate(Number(m.groups!.id), b));
route("PATCH", "/api/templates/:id", (m, b) => d.renameTemplate(Number(m.groups!.id), b));
route("DELETE", "/api/templates/:id", (m) => d.deleteTemplate(Number(m.groups!.id)));

route("POST", "/api/vehicle-types", (_, b) => {
  if (!b.name || !(d.VEHICLE_CATEGORIES as readonly string[]).includes(b.category as string)) throw new Error("bad vehicle type");
  return d.createVehicleType(String(b.name).trim(), b.category as string);
});
route("PATCH", "/api/vehicle-types/:id", (m, b) => d.updateVehicleType(Number(m.groups!.id), b));
route("DELETE", "/api/vehicle-types/:id", (m) => d.deleteVehicleType(Number(m.groups!.id)));

route("PUT", "/api/units/:id/vehicles/:typeId", (m, b) =>
  d.setUnitVehicle(Number(m.groups!.id), Number(m.groups!.typeId), b));
route("DELETE", "/api/units/:id/vehicles/:typeId", (m) =>
  d.removeUnitVehicle(Number(m.groups!.id), Number(m.groups!.typeId)));

route("POST", "/api/operations/:id/frontlines", (m, b) => {
  if (!b.taken_at) throw new Error("taken_at required");
  return d.createFrontline(Number(m.groups!.id), b);
});
route("PATCH", "/api/frontlines/:id", (m, b) => d.updateFrontline(Number(m.groups!.id), b));
route("DELETE", "/api/frontlines/:id", (m) => d.deleteFrontline(Number(m.groups!.id)));

route("POST", "/api/operations/:id/points", (m, b) => d.createMapPoint(Number(m.groups!.id), b));
route("PATCH", "/api/points/:id", (m, b) => d.updateMapPoint(Number(m.groups!.id), b));
route("DELETE", "/api/points/:id", (m) => d.deleteMapPoint(Number(m.groups!.id)));

route("PUT", "/api/frontlines/:id/sitreps/:side", (m, b) => {
  if (!(d.SIDES as readonly string[]).includes(m.groups!.side)) throw new Error("bad side");
  return d.setSitrep(Number(m.groups!.id), m.groups!.side, b);
});
route("DELETE", "/api/frontlines/:id/sitreps/:side", (m) => d.deleteSitrep(Number(m.groups!.id), m.groups!.side));

// The git commit this image was built from (written by scripts/deploy.sh); the Worker compares it to the deployed one.
const BUILD = await readFile(new URL("./BUILD_ID", import.meta.url), "utf8").then((b) => b.trim(), () => "dev");
route("GET", "/api/health", () => ({ ok: true, build: BUILD }));

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".webp": "image/webp", ".json": "application/json", ".ico": "image/x-icon", ".woff2": "font/woff2",
};

/** Built client files; any other path gets index.html so the single-page app loads. */
async function serveStatic(res: ServerResponse, path: string) {
  const file = normalize(join(DIST, decodeURIComponent(path)));
  const target = file.startsWith(DIST) && extname(file) !== "" ? file : join(DIST, "index.html");
  try {
    const body = await readFile(target);
    // Vite fingerprints everything under assets/, so those can be cached for good.
    const cache = path.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-cache";
    res.writeHead(200, { "Content-Type": TYPES[extname(target)] ?? "application/octet-stream", "Cache-Control": cache });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("not found");
  }
}

await d.init();

createServer(async (req, res) => {
  const path = (req.url ?? "").split("?")[0];
  if (path === "/mcp") {
    try {
      return await handleMcp(req, res, req.method === "POST" ? await readJson(req) : undefined);
    } catch (e) {
      console.error("mcp", e);
      if (!res.headersSent) return send(res, 400, { error: (e as Error).message });
      return;
    }
  }
  if (!path.startsWith("/api/")) {
    if (req.method === "GET" || req.method === "HEAD") return serveStatic(res, path);
    return send(res, 404, { error: "not found" });
  }
  for (const [method, re, handler] of routes) {
    if (req.method !== method) continue;
    const m = path.match(re);
    if (!m) continue;
    try {
      const out = await handler(m, method === "GET" || method === "DELETE" ? {} : await readJson(req));
      return send(res, out === undefined ? 204 : 200, out);
    } catch (e) {
      console.error(req.method, path, e);
      return send(res, 400, { error: (e as Error).message });
    }
  }
  send(res, 404, { error: "not found" });
}).listen(PORT, HOST, () => console.log(`C2 on http://${HOST}:${PORT}`));
