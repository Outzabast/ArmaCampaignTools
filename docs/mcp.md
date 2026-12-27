# MCP toolsets

`https://arma.williamfowle.com/mcp` is an MCP server (Streamable HTTP, stateless) with two toolsets:

- **Commander tools** (no prefix): command one side of an operation under fog of war. Code: `app/server/mcp.ts`.
- **Zeus tools** (`zeus_` prefix): an unrestricted Zeus / admin toolset that sees every side and creates, edits and
  deletes anything. Code: `app/server/mcp-zeus.ts`.

Both are on the same endpoint, so an agent playing a commander can also see the Zeus tools. The server instructions
tell it not to use them unless the user says so.

## Fog of war

Every tool takes `side` (`blufor`, `redfor` or `greenfor`): the side the agent commands.

- Own side: full detail. Units, positions, strength, losses, vehicles, Zeus notes, SITREPs.
- Other sides: map contacts only. Position plus what the symbol shows (unit type, echelon, HQ marker). No names,
  strength, losses, vehicles or SITREPs.
- Allied sides: shown in full like your own (units, strength, positions). Set which sides are allied on the
  Operation view (e.g. BLUFOR + GREENFOR when NAPA are partner forces).
- Common knowledge: the operation background, the frontline zones, and the key points with who controls them and each
  side's victory points.

The data itself is shared, so this is a convention the tools keep, not a security boundary.

## Commander tools

| Tool | What it gives |
|---|---|
| `list_operations` | Operation ids, names, maps |
| `get_operation_brief` | Start here: background, own strength, formations, snapshot timeline, contact counts |
| `list_snapshots` | Timeline with own SITREP filed?, own units / contacts on map |
| `get_snapshot` | One moment: zones and front line, own units with grids and strength, contacts, own SITREP |
| `compare_snapshots` | Territory change, own moves (distance, heading), contacts appeared / gone / moved |
| `get_orbat` | Own order of battle as a tree, with strength (optionally vehicles per unit) |
| `get_unit` | One own unit: chain of command, vehicles, notes, position in every snapshot |
| `get_sitreps` | Own SITREP history |
| `measure` | Distance and bearing (deg / mils) between grid references or meter coordinates |
| `view_map` | Image of part of the map (topo or aerial), north up, with the grid, zones, own / allied units and contacts (fog of war applies) |
| `file_sitrep` | Writes the side's SITREP for a snapshot (refuses to overwrite unless asked) |

Strength and losses are current totals; the app does not keep them per snapshot.

Key points (towns, bridges, airfields...) are in `get_operation_brief`, `get_snapshot`, `compare_snapshots` and
`view_map`. Who controls a point is kept per snapshot. A side's victory points are the sum over the points it controls
in that snapshot; contested points score for nobody, and nothing accumulates between snapshots.

Snapshots taken before unit positions were saved per snapshot carry `unit_positions_recorded: false`
(`frontlines.positions_recorded`). For those, the tools give zones and SITREPs but no unit locations or contacts,
and `compare_snapshots` skips unit changes.

## Zeus tools

No `side` argument and no fog of war. They call the same `app/server/db.ts` functions as the app's `/api` routes.

| Tool | What it does |
|---|---|
| `zeus_get_operation` | Whole operation: background, alliances, every side's ORBAT tree with ids, symbols, own personnel and vehicles, positions; snapshot list |
| `zeus_get_snapshot` | One snapshot: zones and lines (points in meters), every unit's position, every side's SITREP |
| `zeus_get_library` | Vehicle type library, templates, maps, vehicle categories, symbol codes |
| `zeus_view_map` | Image of part of the map with every side's units labelled (no fog of war) |
| `zeus_create_operation` / `zeus_update_operation` | New operation; rename, background, alliances |
| `zeus_create_unit` | New unit (catalog symbol fields or raw SIDC), or a whole subtree from a template; optionally on the map |
| `zeus_update_unit` | Name, designation, symbol, personnel, notes, order, parent; side (top-level units, cascades) |
| `zeus_move_units` | Place units in a snapshot (default latest), or take them off the map |
| `zeus_set_unit_vehicles` | A unit's vehicles of one type by status (omitted statuses keep their count) |
| `zeus_create_vehicle_type` / `zeus_update_vehicle_type` | Shared vehicle library |
| `zeus_save_template` / `zeus_rename_template` | Save a unit subtree as a template |
| `zeus_create_snapshot` / `zeus_update_snapshot` | New snapshot (copies the latest by default); label, time, replace all zones and lines |
| `zeus_create_point` / `zeus_update_point` | Key points: type, position, victory points, and who controls it (per snapshot, default latest) |
| `zeus_set_sitrep` | Any side's SITREP for a snapshot (overwrites) |

### Deletes

`zeus_delete_operation`, `zeus_delete_unit`, `zeus_remove_unit_vehicle`, `zeus_delete_vehicle_type`,
`zeus_delete_template`, `zeus_delete_snapshot`, `zeus_delete_point`, `zeus_delete_sitrep`.

Each one is permanent. Its title says DELETE ... (permanent), and its description opens with a warning that nothing
can be undone or restored and that the AI should only delete when the user asked for that deletion. It's marked
`destructiveHint` and needs `confirm_permanent_delete: true`, or the call is refused. The result lists what went,
including cascades: a unit takes all its subordinates, and a vehicle type is removed from every unit in every operation.

## Map images

`view_map` and `zeus_view_map` let an agent read terrain: town names, roads, rivers and bridges, woods and contours on
the topo layer, or imagery on the aerial layer. The view is `centre` + `size_m`, two corners (`from`, `to`), or the
whole map. The server (`app/server/map-view.ts`) stitches the Atlas tiles the app's map uses, crops them to the box,
draws the 100 m grid numbers, zones and unit markers with `sharp`, and returns a JPEG of at most 1600 px plus a short
JSON summary (corner grids, meters per pixel, snapshot).

### Tile cache (R2)

Tiles are kept in the R2 bucket `arma-tiles` so neither the app nor the MCP tools depend on Atlas once a tile has been
used:

- The Worker's `/tiles` route (`worker/index.ts`) reads the edge cache, then the `TILES` R2 binding, then Atlas, and
  saves anything it fetched from Atlas to R2.
- The container's renderer (`app/server/tiles.ts`) keeps a small in-memory cache, then asks `http://tiles.internal/<path>`,
  which the Worker answers itself (`App.outboundByHost`, needs the `ContainerProxy` export) from the bucket or Atlas.
  Fallbacks if that fails: R2 through its S3 API, then Atlas directly. When no tile loads, the tool's error names what
  each source reported.

Both use the key `atlas/<atlas map>/<layer>/<z>/<x>/<y>.webp`, so the bucket fills as the maps get used.

The S3 fallback needs an R2 API token (Object Read & Write on the bucket), set as Worker secrets `R2_ACCESS_KEY_ID` and
`R2_SECRET_ACCESS_KEY` (dashboard: Workers & Pages → arma-campaign-tools → Settings → Variables and Secrets, type
Secret). The endpoint and bucket name are plain vars in `wrangler.jsonc`. Without the secrets the renderer skips R2
and fetches from Atlas.

## Access

Cloudflare Access protects the site. Agents use a second Access app on `arma.williamfowle.com/mcp` that admits
only a service token, and the Worker lets that app's tokens reach `/mcp` and nothing else.

One-time setup (Zero Trust → Access):

1. Service credentials → Service Tokens → create one (or reuse the dynasty agents' token). Keep the client id
   and secret.
2. Applications → Add → Self-hosted: domain `arma.williamfowle.com`, path `mcp`. Policy action **Service Auth**,
   include that service token.
3. Copy the app's AUD tag into `ACCESS_MCP_AUD` in `wrangler.jsonc` and deploy.

Agents then send two headers on every request:

```
CF-Access-Client-Id: <client id>
CF-Access-Client-Secret: <client secret>
```

### Claude Code cloud sessions

The repo's `.mcp.json` declares `arma-c2` and `.claude/settings.json` turns it on, so every cloud session on this
repo loads it. The two Access headers come from the cloud environment's settings:

- Client id: environment variable `ARMA_MCP_CLIENT_ID`, which `.mcp.json` sends as `CF-Access-Client-Id`.
- Client secret: a network secret for host `arma.williamfowle.com`, header `CF-Access-Client-Secret`, no prefix.
  The environment's proxy adds it to every request to that host, and saving it also lets the sandbox reach the host.

### Claude Code on your own machine

There's no proxy to add the headers, so add the server with them. A local-scope server overrides the one in
`.mcp.json`:

```bash
claude mcp add --transport http arma-c2 https://arma.williamfowle.com/mcp \
  --header "CF-Access-Client-Id: <client id>" \
  --header "CF-Access-Client-Secret: <client secret>"
```
