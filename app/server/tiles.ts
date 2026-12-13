// Map tiles for the server-side map renderer (map-view.ts). Lookup order: an in-memory cache, then the R2 bucket the
// Worker also serves /tiles from, then Atlas. A tile fetched from Atlas is written back to R2, so the bucket fills as
// the maps get used and Atlas is only asked once per tile.
//
// R2 is reached through its S3 API (the container cannot use the Worker's R2 binding). The Worker passes the
// settings in as environment variables; without them the cache is skipped and tiles come straight from Atlas.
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

const MEMORY_MAX = 400; // tiles are ~10-60 KB each
const memory = new Map<string, Buffer | null>(); // null: the tile does not exist (outside the map)

function remember(path: string, tile: Buffer | null) {
  memory.delete(path);
  memory.set(path, tile);
  if (memory.size > MEMORY_MAX) memory.delete(memory.keys().next().value!);
}

const r2Url = (path: string) => `${R2_ENDPOINT}/${R2_BUCKET}/${R2_PREFIX}${path}`;

async function fromR2(path: string): Promise<Buffer | undefined> {
  if (!r2) return undefined;
  try {
    const res = await r2.fetch(r2Url(path), { signal: AbortSignal.timeout(5000) });
    if (res.ok) return Buffer.from(await res.arrayBuffer());
    if (res.status !== 404) console.error(`R2 GET ${path}: ${res.status}`);
  } catch (e) {
    console.error(`R2 GET ${path}:`, e);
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

async function fromAtlas(path: string): Promise<Buffer | null> {
  const res = await fetch(`${TILE_ORIGIN}/${path}`, { signal: AbortSignal.timeout(10000) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Atlas ${path}: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** One tile as webp bytes, or null when it does not exist. `path` is "<atlas map>/<layer>/<z>/<x>/<y>.webp". */
export async function getTile(path: string): Promise<Buffer | null> {
  if (!/^\d+\/\d+\/\d+\/\d+\/\d+\.webp$/.test(path)) throw new Error(`bad tile path ${path}`);
  if (memory.has(path)) {
    const hit = memory.get(path)!;
    remember(path, hit);
    return hit;
  }
  let tile: Buffer | null | undefined = await fromR2(path);
  if (tile === undefined) {
    tile = await fromAtlas(path);
    if (tile) toR2(path, tile);
  }
  remember(path, tile);
  return tile;
}
