// Worker in front of the hosted app (arma.williamfowle.com).
//
// - Every request must carry a valid Cloudflare Access JWT. Access sits at the
//   edge already; this check stops anything that reaches the Worker another way.
// - /tiles/* is proxied to the Atlas map tile server and cached at the edge
//   (in dev, Vite does the same proxying).
// - Everything else goes to the Node container (API + built client).

import { Container, getContainer } from "@cloudflare/containers";
import { createRemoteJWKSet, jwtVerify } from "jose";

interface Env {
	APP: DurableObjectNamespace<App>;
	DATABASE_URL: string; // secret: hosted Postgres URL
	CF_VERSION_METADATA: WorkerVersionMetadata;
	ACCESS_TEAM_DOMAIN: string; // e.g. yourteam.cloudflareaccess.com
	ACCESS_AUD: string; // the app's Access application AUD tag
}

export class App extends Container<Env> {
	defaultPort = 8080;
	sleepAfter = "15m";

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.envVars = { DATABASE_URL: env.DATABASE_URL };
	}
}

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

async function accessAllowed(request: Request, env: Env): Promise<boolean> {
	const token = request.headers.get("cf-access-jwt-assertion");
	if (!token || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) {
		return false;
	}
	const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
	jwks ??= createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
	try {
		await jwtVerify(token, jwks, { issuer, audience: env.ACCESS_AUD });
		return true;
	} catch {
		return false;
	}
}

// The client requests /tiles/<atlas map>/<layer>/{z}/{x}/{y}.webp (see app/src/map/config.ts).
const TILE_ORIGIN = "https://atlas.plan-ops.fr/data/1/maps";

async function serveTile(request: Request, path: string, ctx: ExecutionContext): Promise<Response> {
	if (!/^[0-9]+\/[0-9]+\/[0-9]+\/[0-9]+\/[0-9]+\.webp$/.test(path)) {
		return new Response("not found", { status: 404 });
	}
	const cache = caches.default;
	const key = new Request(`${TILE_ORIGIN}/${path}`);
	const hit = await cache.match(key);
	if (hit) return hit;
	const upstream = await fetch(key);
	if (!upstream.ok) return new Response(upstream.body, { status: upstream.status });
	const res = new Response(upstream.body, upstream);
	res.headers.set("cache-control", "public, max-age=604800");
	ctx.waitUntil(cache.put(key, res.clone()));
	return res;
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		if (!(await accessAllowed(request, env))) {
			return new Response("forbidden", { status: 403 });
		}
		const url = new URL(request.url);
		if (request.method === "GET" && url.pathname.startsWith("/tiles/")) {
			return serveTile(request, url.pathname.slice("/tiles/".length), ctx);
		}
		// One container instance per Worker version: a running container keeps its image until it sleeps, and
		// regular use would keep the old one awake forever. The previous version's instance idles out on its own.
		return getContainer(env.APP, env.CF_VERSION_METADATA.id).fetch(request);
	},
} satisfies ExportedHandler<Env>;
