// Map definitions, values taken from each map's Atlas page (atlas.plan-ops.fr/maps/arma3/<worldName>).
// Coordinates everywhere in the app are Arma world meters: x = east, y = north.

export interface TileLayerDef {
  id: string;
  label: string;
  url: string;
}

export interface MapDef {
  /** Arma worldName; stored as an operation's map_id. */
  id: string;
  name: string;
  worldSize: number;
  tileSize: number;
  /** Pixels per meter at zoom 0 (one tile covers the whole world). */
  factor: number;
  maxNativeZoom: number;
  layers: TileLayerDef[];
}

export const MIN_ZOOM = 0;
/** Zoom levels past the deepest native tiles that Leaflet upscales into. */
export const OVERZOOM = 3;

// "/tiles" is proxied to Atlas (by Vite in dev, by the Worker when hosted): /tiles/<atlas map>/<layer>/{z}/{x}/{y}.webp.
const atlasLayers = (atlasMap: number, topo: number, aerial: number): TileLayerDef[] => [
  { id: "topo", label: "Topographic", url: `/tiles/${atlasMap}/${topo}/{z}/{x}/{y}.webp` },
  { id: "aerial", label: "Aerial", url: `/tiles/${atlasMap}/${aerial}/{z}/{x}/{y}.webp` },
];

/** Maps an operation can be played on. */
export const MAPS: MapDef[] = [
  {
    id: "vt7",
    name: "Virolahti - Valtatie 7",
    worldSize: 18001.9,
    tileSize: 224,
    factor: 0.012375,
    maxNativeZoom: 6,
    layers: atlasLayers(124, 124, 297),
  },
  {
    id: "enoch",
    name: "Livonia",
    worldSize: 12800,
    tileSize: 317,
    factor: 0.02475,
    maxNativeZoom: 5,
    layers: atlasLayers(37, 37, 293),
  },
];

export const getMap = (id: string) => MAPS.find((m) => m.id === id) ?? MAPS[0];
export const mapName = (id: string) => MAPS.find((m) => m.id === id)?.name ?? id;
