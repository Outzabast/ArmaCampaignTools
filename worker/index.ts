// Worker in front of the hosted app (arma.williamfowle.com).
//
// - Every request must carry a valid Cloudflare Access JWT. Access sits at the
//   edge already; this check stops anything that reaches the Worker another way.
// - /mcp is the commander toolset for AI agents (app/server/mcp.ts); agents sign in with an Access service token.
// - /tiles/* is proxied to the Atlas map tile server and cached at the edge
//   (in dev, Vite does the same proxying).
// - Everything else goes to the Node container (API + built client).

import { Container, getContainer } from "@cloudflare/containers";
// Needed for App.outboundByHost (the container's requests to tiles.internal are answered by the Worker).
export { ContainerProxy } from "@cloudflare/containers";
import { createRemoteJWKSet, jwtVerify } from "jose";

interface Env {
	APP: DurableObjectNamespace<App>;
	DATABASE_URL: string; // secret: hosted Postgres URL
	BUILD_ID: string; // git commit the Worker was deployed with (scripts/deploy.sh); the image carries the same id
	ACCESS_TEAM_DOMAIN: string; // e.g. yourteam.cloudflareaccess.com
	ACCESS_AUD: string; // the app's Access application AUD tag
	ACCESS_MCP_AUD: string; // AUD of the /mcp-only Access app that agents' service token signs in to
	TILES: R2Bucket; // map tile cache, keys "atlas/<atlas map>/<layer>/<z>/<x>/<y>.webp"
	R2_ENDPOINT: string; // the same bucket through the S3 API, for the container (app/server/tiles.ts)
	R2_BUCKET: string;
	R2_ACCESS_KEY_ID?: string; // secrets: R2 API token with Object Read & Write on the bucket
	R2_SECRET_ACCESS_KEY?: string;
}

// How often a running container's build is compared against the deployed one.
const BUILD_CHECK_MS = 30_000;

export class App extends Container<Env> {
	defaultPort = 8080;
	sleepAfter = "15m";
	private buildCheckedAt = 0;
	/** Outcome of the last build check, returned in the x-c2-build-check header for diagnosing deploys. */
	private lastCheck = "not checked yet";

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.envVars = {
			DATABASE_URL: env.DATABASE_URL,
			R2_ENDPOINT: env.R2_ENDPOINT ?? "",
			R2_BUCKET: env.R2_BUCKET ?? "",
			R2_ACCESS_KEY_ID: env.R2_ACCESS_KEY_ID ?? "",
			R2_SECRET_ACCESS_KEY: env.R2_SECRET_ACCESS_KEY ?? "",
		};
	}

	override async fetch(request: Request): Promise<Response> {
		await this.replaceIfStale();
		const res = await super.fetch(request);
		const out = new Response(res.body, res);
		out.headers.set("x-c2-build-check", this.lastCheck);
		return out;
	}

	// A running container keeps its image until it stops, and regular use keeps it from idling out, so a new deploy
	// would never go live. When the running build differs from the deployed one, stop it; the next start uses the
	// current image. Until Cloudflare finishes rolling the image out a restart can still come up on the old build,
	// so this keeps checking (at most every BUILD_CHECK_MS) until they match.
	private async replaceIfStale(): Promise<void> {
		const want = this.env.BUILD_ID;
		if (!want || Date.now() - this.buildCheckedAt < BUILD_CHECK_MS) return;
		this.buildCheckedAt = Date.now();
		try {
			// Ask the container itself: after a Worker update the library's own state can say "stopped" while the old
			// container is still serving. If it isn't running, this starts it, which is fine: we then check what came up.
			const res = await this.containerFetch("http://container/api/health");
			const { build } = (await res.json()) as { build?: string };
			const stamp = new Date().toISOString();
			if (build !== want) {
				console.log(`container build ${build ?? "unknown"} != deployed ${want}: restarting`);
				await this.destroy();
				this.lastCheck = `${stamp} restarted: running ${build ?? "unknown"}, deployed ${want}`;
			} else {
				this.lastCheck = `${stamp} ok: ${build}`;
			}
		} catch (err) {
			console.error("build check failed", err);
			this.lastCheck = `${new Date().toISOString()} failed: ${err instanceof Error ? err.message : String(err)}`;
		}
	}
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

// A token for the site app opens every path; a token for the /mcp app (agents' service token) opens only /mcp.
async function accessAllowed(request: Request, env: Env): Promise<boolean> {
	const token = request.headers.get("cf-access-jwt-assertion");
	if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
		return false;
	}
	const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
	jwks ??= createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
	const audiences = [env.ACCESS_AUD, env.ACCESS_MCP_AUD].filter(Boolean);
	try {
		const { payload } = await jwtVerify(token, jwks, { issuer, audience: audiences });
		const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
		return aud.includes(env.ACCESS_AUD) || new URL(request.url).pathname === "/mcp";
	} catch {
		return false;
	}
}

// The client requests /tiles/<atlas map>/<layer>/{z}/{x}/{y}.webp (see app/src/map/config.ts).
// Lookup order: edge cache, the TILES bucket, then Atlas. A tile from Atlas is saved to the bucket, so Atlas is asked
// once per tile; the container's map renderer (app/server/tiles.ts) reads and fills the same bucket.
const TILE_ORIGIN = "https://atlas.plan-ops.fr/data/1/maps";
const TILE_HEADERS = { "content-type": "image/webp", "cache-control": "public, max-age=604800" };

const TILE_PATH = /^[0-9]+\/[0-9]+\/[0-9]+\/[0-9]+\/[0-9]+\.webp$/;

/** A tile from the TILES bucket, or from Atlas (then saved to the bucket). `save` defers the bucket write when it can. */
async function storedTile(path: string, env: Env, save: (p: Promise<unknown>) => void): Promise<Response> {
	const stored = env.TILES ? await env.TILES.get(`atlas/${path}`).catch(() => null) : null;
	if (stored) return new Response(stored.body, { headers: TILE_HEADERS });
	const upstream = await fetch(`${TILE_ORIGIN}/${path}`);
	if (!upstream.ok) return new Response(upstream.body, { status: upstream.status });
	const bytes = await upstream.arrayBuffer();
	if (env.TILES) {
		save(env.TILES.put(`atlas/${path}`, bytes, { httpMetadata: { contentType: "image/webp" } }).catch((e) => console.error("R2 put", path, e)));
	}
	return new Response(bytes, { headers: TILE_HEADERS });
}

async function serveTile(path: string, env: Env, ctx: ExecutionContext): Promise<Response> {
	if (!TILE_PATH.test(path)) return new Response("not found", { status: 404 });
	const cache = caches.default;
	const key = new Request(`${TILE_ORIGIN}/${path}`);
	const hit = await cache.match(key);
	if (hit) return hit;
	const res = await storedTile(path, env, (p) => ctx.waitUntil(p));
	if (res.ok) ctx.waitUntil(cache.put(key, res.clone()));
	return res;
}

// The container's map renderer (app/server/tiles.ts) asks http://tiles.internal/<path>; the Worker answers from the
// bucket or Atlas, so the container needs neither R2 credentials nor its own route to Atlas.
App.outboundByHost = {
	"tiles.internal": async (req: Request, env: unknown) => {
		const path = new URL(req.url).pathname.replace(/^\/+/, "");
		if (!TILE_PATH.test(path)) return new Response("not found", { status: 404 });
		return storedTile(path, env as Env, async (p) => void (await p));
	},
};

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		if (!(await accessAllowed(request, env))) {
			return new Response("forbidden", { status: 403 });
		}
		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname.startsWith("/tiles/")) {
			return serveTile(url.pathname.slice("/tiles/".length), env, ctx);
		}
		// One Durable Object per build. After a deploy, an existing Durable Object can keep running the previous Worker
		// code and settings (BUILD_ID included) for as long as it stays busy, so it would never notice its container is
		// stale. A new build gets a fresh object running the new code; the old one gets no more requests and its
		// container sleeps after sleepAfter. replaceIfStale still covers the image rollout lagging behind the deploy.
		return getContainer(env.APP, env.BUILD_ID || undefined).fetch(request);
	},
} satisfies ExportedHandler<Env>;
