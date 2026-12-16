// Map tiles for the server-side map renderer (map-view.ts). Lookup order:
//   1. an in-memory cache;
//   2. http://tiles.internal/<path>, which the Worker answers itself (App.outboundByHost in worker/index.ts) from the
//      R2 bucket it also serves /tiles from, or from Atlas, saving the tile to the bucket;
//   3. fallbacks if that is unavailable: the bucket through R2's S3 API, then Atlas directly (a tile from Atlas is
//      written back to R2).
// The S3 fallback needs these settings, which the Worker passes in as environment variables:
//   R2_ENDPOINT           https://<account id>.r2.cloudflarestorage.com
//   R2_BUCKET             bucket name
//   R2_ACCESS_KEY_ID      R2 API token, Object Read & Write on that bucket
//   R2_SECRET_ACCESS_KEY
import { AwsClient } from "aws4fetch";

/** Same origin and path layout as the Worker's /tiles proxy: <atlas map>/<layer>/<z>/<x>/<y>.webp. */
const TILE_ORIGIN = process.env.TILE_ORIGIN ?? "https://atlas.plan-ops.fr/data/1/maps";
/** Key prefix in the bucket; the Worker uses the same one. */
export const R2_PREFIX = "atlas/";

const R2_ENDPOINT = process.env.R2_ENDPOINT?.replace(/\/+$/, "");
const R2_BUCKET = process.env.R2_BUCKET;
const r2 =
  R2_ENDPOINT && R2_BUCKET && process.env.R2_ACCESS_KEY_ID && process.env.R2_SECRET_ACCESS_KEY
    ? new AwsClient({ accessKeyId: process.env.R2_ACCESS_KEY_ID, secretAccessKey: process.env.R2_SECRET_ACCESS_KEY, service: "s3", region: "auto" })
    : undefined;

/** The Worker-answered tile host (see App.outboundByHost). */
const TILE_PROXY = process.env.TILE_PROXY ?? "http://tiles.internal";

// Recently used tiles, least recently used first. Capped by bytes: the container only has 256 MiB in all.
const MEMORY_MAX_BYTES = 16 * 1024 * 1024;
const memory = new Map<string, Buffer | null>(); // null: the tile does not exist (outside the map)
let memoryBytes = 0;

function remember(path: string, tile: Buffer | null) {
  const old = memory.get(path);
  if (old) memoryBytes -= old.length;
  memory.delete(path);
  memory.set(path, tile);
  if (tile) memoryBytes += tile.length;
  while (memoryBytes > MEMORY_MAX_BYTES && memory.size > 1) {
    const [k, v] = memory.entries().next().value!;
    memory.delete(k);
    if (v) memoryBytes -= v.length;
  }
}

/** The last R2 read error, for the renderer to report when no tile loads at all. */
export let lastR2Error: string | undefined;
/** Whether the R2 cache is configured (all four settings present). */
export const r2Configured = !!r2;

const r2Url = (path: string) => `${R2_ENDPOINT}/${R2_BUCKET}/${R2_PREFIX}${path}`;

async function fromR2(path: string): Promise<Buffer | undefined> {
  if (!r2) return undefined;
  try {
    const res = await r2.fetch(r2Url(path), { signal: AbortSignal.timeout(5000) });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    if (res.status !== 404) {
      lastR2Error = `R2 GET ${path}: HTTP ${res.status}`;
      console.error(lastR2Error);
    }
  } catch (e) {
    lastR2Error = `R2 GET ${path}: ${why(e)}`;
    console.error(lastR2Error);
  }
  return undefined;
}

function toR2(path: string, tile: Buffer) {
  if (!r2) return;
  r2.fetch(r2Url(path), { method: "PUT", body: tile, headers: { "content-type": "image/webp" }, signal: AbortSignal.timeout(10000) })
    .then((res) => {
      if (!res.ok) console.error(`R2 PUT ${path}: ${res.status}`);
    })
    .catch((e) => console.error(`R2 PUT ${path}:`, e));
}

/** Why a request failed, including the network cause Node hides behind "fetch failed". */
export function why(e: unknown): string {
  if (!(e instanceof Error)) return String(e);
  const c = e.cause as { code?: string; message?: string } | undefined;
  return c ? `${e.message} (${c.code ?? c.message ?? "no cause"})` : e.message;
}

async function fromAtlas(path: string): Promise<Buffer | null> {
  let res: Response;
  try {
    res = await fetch(`${TILE_ORIGIN}/${path}`, {
      headers: { "user-agent": "arma-campaign-tools (map renderer)", accept: "image/webp,image/*" },
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw new Error(`Atlas ${path}: ${why(e)}`);
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Atlas ${path}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Through the Worker. undefined: the proxy did not answer usefully (fall back); null: the tile does not exist. */
async function fromProxy(path: string): Promise<Buffer | null | undefined> {
  try {
    const res = await fetch(`${TILE_PROXY}/${path}`, { signal: AbortSignal.timeout(15000) });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    if (res.status === 404) return null;
    lastProxyError = `tiles.internal ${path}: HTTP ${res.status}`;
  } catch (e) {
    lastProxyError = `tiles.internal ${path}: ${why(e)}`;
  }
  console.error(lastProxyError);
  return undefined;
}

/** The last error from the Worker tile proxy, for error messages. */
export let lastProxyError: string | undefined;

/** One tile as webp bytes, or null when it does not exist. `path` is "<atlas map>/<layer>/<z>/<x>/<y>.webp". */
export async function getTile(path: string): Promise<Buffer | null> {
  if (!/^\d+\/\d+\/\d+\/\d+\/\d+\.webp$/.test(path)) throw new Error(`bad tile path ${path}`);
  if (memory.has(path)) {
    const hit = memory.get(path)!;
    remember(path, hit);
    return hit;
  }
  let tile: Buffer | null | undefined = await fromProxy(path);
  if (tile === undefined) tile = await fromR2(path);
  if (tile === undefined) {
    tile = await fromAtlas(path);
    if (tile) toR2(path, tile);
  }
  remember(path, tile);
  return tile;
}

/** What the tile sources last reported, for error messages. */
export function tileSourceStatus(): string {
  return [
    `Worker tile proxy: ${lastProxyError ?? "no errors"}`,
    `R2 over S3: ${r2Configured ? (lastR2Error ?? "no read errors") : "not configured"}`,
  ].join("; ");
}
