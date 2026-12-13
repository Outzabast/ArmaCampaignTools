# Commander MCP toolset

`https://arma.williamfowle.com/mcp` is an MCP server (Streamable HTTP, stateless) that lets an AI agent command
one side of an operation. The code is in `app/server/mcp.ts`.

## Fog of war

Every tool takes `side` (`blufor`, `redfor` or `greenfor`): the side the agent commands.

- Own side: full detail. Units, positions, strength, losses, vehicles, Zeus notes, SITREPs.
- Other sides: map contacts only. Position plus what the symbol shows (unit type, echelon, HQ marker). No names,
  strength, losses, vehicles or SITREPs.
- Allied sides: shown in full like your own (units, strength, positions). Set which sides are allied on the
  Operation view (e.g. BLUFOR + GREENFOR when NAPA are partner forces).
- Common knowledge: the operation background and the frontline zones.

The data itself is shared, so this is a convention the tools keep, not a security boundary.

## Tools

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
| `file_sitrep` | Writes the side's SITREP for a snapshot (refuses to overwrite unless asked) |

Strength and losses are current totals; the app does not keep them per snapshot.

Snapshots taken before unit positions were saved per snapshot carry `unit_positions_recorded: false`
(`frontlines.positions_recorded`). For those, the tools give zones and SITREPs but no unit locations or contacts,
and `compare_snapshots` skips unit changes.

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

For example, in Claude Code:

```bash
claude mcp add --transport http arma-c2 https://arma.williamfowle.com/mcp \
  --header "CF-Access-Client-Id: <client id>" \
  --header "CF-Access-Client-Secret: <client secret>"
```
