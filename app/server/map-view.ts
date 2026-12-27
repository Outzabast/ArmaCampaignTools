// Renders part of an operation's map as an image for the view_map / zeus_view_map MCP tools: Atlas tiles (topographic
// or aerial) stitched and cropped to the requested box, with the grid, frontline zones and unit markers drawn on top.
// Coordinates are Arma world meters (x east, y north); the tile maths matches the client's Leaflet CRS (src/map/crs.ts).
import ms from "milsymbol";
import sharp from "sharp";
import { z } from "zod";
import type { MapDef } from "../src/map/config.ts";
import { pointSymbol } from "../src/orbat/points.ts";
import type { MapPoint, Pt, Shape } from "../src/types.ts";
import { grid, parsePoint } from "./mcp-common.ts";

// The container has 256 MiB and a fraction of one CPU. libvips (under sharp) by default keeps a cache of recent
// operations (~100 MB) and runs a thread per host CPU, each with its own buffers; together they got the container
// OOM-killed on the first whole-map render. Keep it to one thread and no cache.
sharp.cache(false);
sharp.concurrency(1);

/** One render at a time: parallel view_map calls would otherwise multiply the peak memory. */
let renderQueue: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(fn: () => Promise<T>): Promise<T> {
  const run = renderQueue.then(fn, fn);
  renderQueue = run.catch(() => undefined);
  return run;
}

/** Runs `fn` over `items` with at most `limit` in flight. */
async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  }));
}

export const viewArgs = {
  centre: z.string().optional().describe('Centre of the view: grid reference ("052 096", "0520 0960") or "x, y" meters. Use with size_m.'),
  size_m: z.number().min(200).max(20000).optional().describe("Width and height of the view in meters (default 3000). Use with centre."),
  from: z.string().optional().describe("One corner of the view (e.g. the south-west), instead of centre/size_m. Use with to."),
  to: z.string().optional().describe("The opposite corner (e.g. the north-east). Use with from."),
  layer: z.enum(["topo", "aerial"]).optional().describe("topo (default): contours, roads, rivers, woods, town names. aerial: satellite imagery."),
  show_units: z.boolean().optional().describe("Draw unit markers (default true)."),
  show_zones: z.boolean().optional().describe("Draw frontline zones and lines (default true)."),
  show_points: z.boolean().optional().describe("Draw key points with who controls them and their victory points (default true)."),
};
export type ViewArgs = { centre?: string; size_m?: number; from?: string; to?: string; layer?: "topo" | "aerial"; show_units?: boolean; show_zones?: boolean; show_points?: boolean };

export interface Marker {
  at: Pt;
  /** Stored side: friend, hostile, neutral or unknown (sets the colour and shape). */
  side: string;
  label: string;
  hq?: boolean;
}

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The box to show, from either centre + size_m or from + to, clamped to the map. */
export function resolveBox(map: MapDef, a: ViewArgs): Box {
  let box: Box;
  if (a.from || a.to) {
    if (!a.from || !a.to) throw new Error("Give both from and to, or centre and size_m.");
    const p = parsePoint(a.from);
    const q = parsePoint(a.to);
    box = { x0: Math.min(p[0], q[0]), y0: Math.min(p[1], q[1]), x1: Math.max(p[0], q[0]), y1: Math.max(p[1], q[1]) };
  } else {
    const c = a.centre ? parsePoint(a.centre) : ([map.worldSize / 2, map.worldSize / 2] as Pt);
    const h = (a.size_m ?? (a.centre ? 3000 : map.worldSize)) / 2;
    box = { x0: c[0] - h, y0: c[1] - h, x1: c[0] + h, y1: c[1] + h };
  }
  const W = map.worldSize;
  box = { x0: Math.max(0, box.x0), y0: Math.max(0, box.y0), x1: Math.min(W, box.x1), y1: Math.min(W, box.y1) };
  if (box.x1 - box.x0 < 100 || box.y1 - box.y0 < 100) throw new Error("The view is outside the map or smaller than 100 m.");
  return box;
}

const MAX_PX = 1600; // longest side of the image
const MIN_PX = 900; // small views are scaled up to this so markers and labels stay readable
const GRID_STEPS = [100, 200, 500, 1000, 2000, 5000];

const COLOURS: Record<string, { fill: string; stroke: string }> = {
  friend: { fill: "#2f6fe0", stroke: "#0b2d6b" },
  hostile: { fill: "#e0322f", stroke: "#6b0b0b" },
  neutral: { fill: "#2fa84f", stroke: "#0b4d1d" },
  unknown: { fill: "#e0c02f", stroke: "#6b5a0b" },
  contested: { fill: "#f59e0b", stroke: "#92400e" },
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** Parses a layer's tile URL template (/tiles/<atlas map>/<layer>/{z}/{x}/{y}.webp) into its tile path prefix. */
function tilePrefix(map: MapDef, layer: string): string {
  const def = map.layers.find((l) => l.id === layer) ?? map.layers[0];
  const m = def.url.match(/^\/tiles\/(\d+)\/(\d+)\//);
  if (!m) throw new Error(`Map ${map.id} has no tile layer ${layer}.`);
  return `${m[1]}/${m[2]}`;
}

export interface RenderInput {
  map: MapDef;
  box: Box;
  layer: "topo" | "aerial";
  shapes: Shape[];
  /** Key points, with `control` as of the snapshot drawn. */
  points: MapPoint[];
  markers: Marker[];
  getTile: (path: string) => Promise<Buffer | null>;
}

export function renderMap(input: RenderInput) {
  return oneAtATime(() => render(input));
}

async function render({ map, box, layer, shapes, points, markers, getTile }: RenderInput) {
  const spanX = box.x1 - box.x0;
  const spanY = box.y1 - box.y0;
  const longest = Math.max(spanX, spanY);

  // Lowest zoom whose tiles are at least ~90% of the output resolution, so we fetch as few tiles as needed.
  const outLongest = Math.min(MAX_PX, Math.max(MIN_PX, Math.round(longest * map.factor * 2 ** map.maxNativeZoom)));
  let zoom = 0;
  while (zoom < map.maxNativeZoom && longest * map.factor * 2 ** zoom < outLongest * 0.9) zoom++;
  const s = map.factor * 2 ** zoom; // tile pixels per meter
  const T = map.tileSize;
  const tilesAcross = Math.ceil((map.worldSize * s) / T);

  const left = box.x0 * s;
  const right = box.x1 * s;
  const top = (map.worldSize - box.y1) * s;
  const bottom = (map.worldSize - box.y0) * s;
  const tx0 = Math.floor(left / T);
  const tx1 = Math.min(tilesAcross - 1, Math.floor((right - 1e-6) / T));
  const ty0 = Math.floor(top / T);
  const ty1 = Math.min(tilesAcross - 1, Math.floor((bottom - 1e-6) / T));

  const prefix = tilePrefix(map, layer);
  const coords: [number, number][] = [];
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) coords.push([tx, ty]);
  // Decoded tiles stay raw RGB (no PNG round trips) and only a few are fetched and decoded at once.
  const raw = { width: T, height: T, channels: 3 as const };
  const tiles: sharp.OverlayOptions[] = [];
  let missing = 0;
  let firstError: string | undefined;
  await eachLimited(coords, 4, async ([tx, ty]) => {
    try {
      const buf = await getTile(`${prefix}/${zoom}/${tx}/${ty}.webp`);
      if (!buf) return;
      const input = await sharp(buf).resize(T, T, { fit: "fill" }).removeAlpha().raw().toBuffer();
      tiles.push({ input, raw, left: (tx - tx0) * T, top: (ty - ty0) * T });
    } catch (e) {
      console.error("tile", e);
      firstError ??= e instanceof Error ? e.message : String(e);
      missing++;
    }
  });
  if (!tiles.length) throw new Error(`Could not load any map tiles for this view. First error: ${firstError ?? "none (every tile was empty)"}`);

  const mosaicW = (tx1 - tx0 + 1) * T;
  const mosaicH = (ty1 - ty0 + 1) * T;
  // Read back the layout sharp reports: composite() outputs RGBA even onto an RGB canvas, and reading those pixels
  // as RGB garbles the image (grey, with dotted lines).
  const { data: mosaic, info } = await sharp({ create: { width: mosaicW, height: mosaicH, channels: 3, background: "#d9d9d9" } })
    .composite(tiles)
    .raw()
    .toBuffer({ resolveWithObject: true });
  tiles.length = 0; // let the decoded tiles go before the next step

  const outW = spanX >= spanY ? outLongest : Math.round((outLongest * spanX) / spanY);
  const outH = spanY >= spanX ? outLongest : Math.round((outLongest * spanY) / spanX);
  const svg = overlay(box, outW, outH, shapes, points, markers);
  // sharp applies extract, then resize, then composite, so crop, scale and overlay happen in one pass.
  const image = await sharp(mosaic, { raw: { width: info.width, height: info.height, channels: info.channels } })
    .extract({ left: Math.round(left - tx0 * T), top: Math.round(top - ty0 * T), width: Math.max(1, Math.round(right - left)), height: Math.max(1, Math.round(bottom - top)) })
    .resize(outW, outH, { fit: "fill" })
    .composite([{ input: Buffer.from(svg), left: 0, top: 0 }])
    .jpeg({ quality: 82 })
    .toBuffer();
  return { image, width: outW, height: outH, meters_per_pixel: +(spanX / outW).toFixed(2), zoom, missing_tiles: missing };
}

function overlay(box: Box, W: number, H: number, shapes: Shape[], points: MapPoint[], markers: Marker[]): string {
  const sx = W / (box.x1 - box.x0);
  const px = (x: number) => (x - box.x0) * sx;
  const py = (y: number) => (box.y1 - y) * sx;
  const P = (p: Pt) => `${px(p[0]).toFixed(1)},${py(p[1]).toFixed(1)}`;
  const out: string[] = [];
  const halo = 'stroke="#fff" stroke-width="3" paint-order="stroke" stroke-linejoin="round"';

  // Zones under everything else.
  for (const sh of shapes) {
    const c = COLOURS[sh.kind] ?? COLOURS.unknown;
    if (sh.type === "zone" && sh.points.length >= 3) {
      out.push(`<polygon points="${sh.points.map(P).join(" ")}" fill="${c.fill}" fill-opacity="0.16" stroke="${c.stroke}" stroke-width="2" stroke-opacity="0.8"/>`);
    } else if (sh.type === "line") {
      out.push(`<polyline points="${sh.points.map(P).join(" ")}" fill="none" stroke="#111" stroke-width="3" stroke-dasharray="10 6"/>`);
    }
  }

  // Grid: lines at least ~70 px apart, labelled with the 3-digit (100 m) grid numbers along the top and left edges.
  const step = GRID_STEPS.find((g) => g * sx >= 70) ?? GRID_STEPS.at(-1)!;
  const lab = (v: number) => String(Math.floor(v / 100)).padStart(3, "0");
  for (let x = Math.ceil(box.x0 / step) * step; x <= box.x1; x += step) {
    out.push(`<line x1="${px(x).toFixed(1)}" y1="0" x2="${px(x).toFixed(1)}" y2="${H}" stroke="#000" stroke-opacity="0.45" stroke-width="1"/>`);
    out.push(`<text x="${(px(x) + 3).toFixed(1)}" y="14" font-size="13" ${halo}>${lab(x)}</text>`);
  }
  for (let y = Math.ceil(box.y0 / step) * step; y <= box.y1; y += step) {
    out.push(`<line x1="0" y1="${py(y).toFixed(1)}" x2="${W}" y2="${py(y).toFixed(1)}" stroke="#000" stroke-opacity="0.45" stroke-width="1"/>`);
    out.push(`<text x="3" y="${(py(y) - 3).toFixed(1)}" font-size="13" ${halo}>${lab(y)}</text>`);
  }

  // Key points: the same symbols as the app (installation frame with a bar on top), name and victory points below.
  for (const p of points) {
    if (p.x < box.x0 || p.x > box.x1 || p.y < box.y0 || p.y > box.y1) continue;
    const { sidc, options } = pointSymbol(p.type, p.control);
    const sym = new ms.Symbol(sidc, { size: 22, outlineWidth: 3, outlineColor: "#ffffff", ...options });
    const { height } = sym.getSize();
    const a = sym.getAnchor();
    const [x, y] = [px(p.x), py(p.y)];
    out.push(sym.asSVG().replace("<svg ", `<svg x="${(x - a.x).toFixed(1)}" y="${(y - a.y).toFixed(1)}" `));
    out.push(`<text x="${x.toFixed(1)}" y="${(y - a.y + height + 11).toFixed(1)}" font-size="12" font-weight="bold" text-anchor="middle" ${halo}>${esc(p.name)}${p.vp ? ` (${p.vp} VP)` : ""}</text>`);
  }

  // Units: friend rectangle, hostile diamond, neutral square, unknown circle (APP-6 frame shapes), label beside.
  for (const m of markers) {
    if (m.at[0] < box.x0 || m.at[0] > box.x1 || m.at[1] < box.y0 || m.at[1] > box.y1) continue;
    const x = px(m.at[0]);
    const y = py(m.at[1]);
    const c = COLOURS[m.side] ?? COLOURS.unknown;
    const style = `fill="${c.fill}" stroke="${c.stroke}" stroke-width="2"`;
    if (m.side === "friend") out.push(`<rect x="${x - 11}" y="${y - 7.5}" width="22" height="15" ${style}/>`);
    else if (m.side === "hostile") out.push(`<polygon points="${x},${y - 11} ${x + 11},${y} ${x},${y + 11} ${x - 11},${y}" ${style}/>`);
    else if (m.side === "neutral") out.push(`<rect x="${x - 8.5}" y="${y - 8.5}" width="17" height="17" ${style}/>`);
    else out.push(`<circle cx="${x}" cy="${y}" r="9" ${style}/>`);
    if (m.hq) out.push(`<line x1="${x - 11}" y1="${y}" x2="${x - 11}" y2="${y + 18}" stroke="${c.stroke}" stroke-width="2"/>`);
    out.push(`<text x="${x + 14}" y="${y + 4.5}" font-size="13" font-weight="bold" fill="${c.stroke}" ${halo}>${esc(m.label)}</text>`);
  }

  // Scale bar and corner grids.
  const bar = step * sx;
  out.push(`<rect x="${W - bar - 22}" y="${H - 34}" width="${bar + 14}" height="26" fill="#fff" fill-opacity="0.8"/>`);
  out.push(`<line x1="${W - bar - 15}" y1="${H - 14}" x2="${W - 15}" y2="${H - 14}" stroke="#000" stroke-width="3"/>`);
  out.push(`<text x="${W - bar - 15}" y="${H - 19}" font-size="12">${step >= 1000 ? `${step / 1000} km` : `${step} m`}</text>`);
  out.push(`<text x="4" y="${H - 6}" font-size="12" ${halo}>SW ${grid(box.x0, box.y0, 3)}  NE ${grid(box.x1, box.y1, 3)}  (north up)</text>`);

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" font-family="DejaVu Sans, sans-serif">${out.join("")}</svg>`;
}

const ECH_SHORT: Record<string, string> = {
  "Team / crew": "Tm",
  Squad: "Sqd",
  Section: "Sect",
  "Platoon / detachment": "Plt",
  "Company / battery / troop": "Coy",
  "Battalion / squadron": "Bn",
  "Regiment / group": "Regt",
  Brigade: "Bde",
  Division: "Div",
  Corps: "Corps",
  Army: "Army",
};

/** Short contact label from what the symbol shows, e.g. "Motorized infantry Coy HQ". */
export function contactLabel(d: { type: string; echelon?: string; marker?: string }): string {
  return [d.type, d.echelon ? (ECH_SHORT[d.echelon] ?? d.echelon) : "", d.marker === "Headquarters" ? "HQ" : ""].filter(Boolean).join(" ");
}

export const imageResult = (image: Buffer, meta: unknown) => ({
  content: [
    { type: "image" as const, data: image.toString("base64"), mimeType: "image/jpeg" },
    { type: "text" as const, text: JSON.stringify(meta, null, 1) },
  ],
});
