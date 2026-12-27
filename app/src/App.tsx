import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type L from "leaflet";
import { GameMap, type MeasureRequest } from "./map/GameMap";
import type { MeasureMode } from "./map/MeasureTool";
import { UnitLayer } from "./map/UnitLayer";
import { PointLayer } from "./map/PointLayer";
import { FrontlineLayer, SHAPE_COLOR, hitTestShape, type DrawControl, type DrawMode, type DrawTool } from "./map/FrontlineLayer";
import { metersPerPixel, simplifyPoints } from "./map/simplify";
import { useStore } from "./store";
import { useOperation } from "./opContext";
import { getMap, mapName } from "./map/config";
import { SIDES, SIDE_LABEL, type Side, type ShapeKind } from "./types";
import { UiCtx, type MenuItem, type Placing, type Tab } from "./ui/common";
import { ContextMenu } from "./ui/ContextMenu";
import { OrbatList } from "./ui/OrbatList";
import { OrbatModal } from "./ui/OrbatModal";
import { UnitEditor } from "./ui/UnitEditor";
import { VehicleLibrary } from "./ui/VehicleLibrary";
import { SituationPanel } from "./ui/SituationPanel";
import { PointsPanel } from "./ui/PointsPanel";
import { pointType } from "./orbat/points";
import { OperationView } from "./ui/OperationView";
import { DRAW_TOOLS, DrawModeSwitch, FrontlinePanel, KIND_LABEL, type FrontState, type FrontView } from "./ui/FrontlinePanel";

const MIN_POINTS = { zone: 3, line: 2 } as const;
/** Lower-cases a label for use mid-sentence, leaving acronyms like BLUFOR alone. */
const midSentence = (label: string) => label.replace(/^[A-Z][a-z]/, (m) => m.toLowerCase());

/** Small localStorage-backed preference; falls back silently when storage is unavailable. */
function usePref<T extends string | number>(key: string, initial: T) {
  const [v, setV] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (typeof initial === "number" ? (Number(raw) as T) : (raw as T));
    } catch {
      return initial;
    }
  });
  const set = useCallback((n: T) => {
    setV(n);
    try {
      localStorage.setItem(key, String(n));
    } catch {
      /* ignore */
    }
  }, [key]);
  return [v, set] as const;
}

export function App() {
  const s = useStore();
  const { operation, switchOperation } = useOperation();
  const [map, setMap] = useState<L.Map | null>(null);
  const [placing, setPlacingRaw] = useState<Placing>(null);
  const [visibleSides, setVisibleSides] = useState<Set<Side>>(new Set(SIDES));
  const [tab, setTab] = useState<Tab>("orbat");
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuItem[] } | null>(null);

  const [measure, setMeasure] = useState<MeasureRequest>({ mode: "off", nonce: 0 });
  const [tool, setToolRaw] = useState<DrawTool | null>(null);
  const [drawCount, setDrawCount] = useState(0);
  const drawControl = useRef<DrawControl | null>(null);
  const [shapeId, setShapeId] = useState<string | null>(null);
  const [showFront, setShowFront] = useState(true);
  const [showPrevious, setShowPrevious] = useState(false);
  const [drawMode, setDrawMode] = usePref<DrawMode>("fl.drawMode", "points");
  const [detail, setDetail] = usePref<number>("fl.detailPx", 3);
  const [showPoints, setShowPoints] = useState(true);
  const [selectedPointId, selectPoint] = useState<number | null>(null);
  const [frontView, setFrontView] = usePref<FrontView>("fl.view", "draw");
  // Map (map + side panel) or Operation (whole-operation overview). The map stays mounted while hidden.
  const [view, setView] = usePref<"map" | "operation">("c2.view", "map");
  const onMap = view === "map";

  // One map tool at a time: starting any of measure / bearing / place unit / draw shape cancels the others.
  const startMeasure = useCallback((mode: MeasureMode, seed?: L.LatLng) => {
    if (mode !== "off") {
      setToolRaw(null);
      setPlacingRaw(null);
    }
    setMeasure((m) => (mode === "off" && m.mode === "off" ? m : { mode, seed, nonce: m.nonce + 1 }));
  }, []);
  const setPlacing = useCallback(
    (p: Placing) => {
      if (p) {
        setToolRaw(null);
        startMeasure("off");
      }
      setPlacingRaw(p);
    },
    [startMeasure],
  );
  const setTool = useCallback(
    (t: DrawTool | null) => {
      if (t) {
        setPlacingRaw(null);
        startMeasure("off");
      }
      setToolRaw(t);
    },
    [startMeasure],
  );

  const front = s.activeFront;
  const frontIdx = front ? s.frontlines.findIndex((f) => f.id === front.id) : -1;
  const previous = frontIdx > 0 ? s.frontlines[frontIdx - 1] : null;
  const simplify = (id: string) => {
    if (!map || !front) return;
    // Same tolerance (in screen pixels) as freehand drawing, at the zoom level you are looking at.
    const tol = Math.max(detail, 2) * metersPerPixel(map);
    s.saveShapes(front.id, front.shapes.map((sh) => (sh.id === id ? { ...sh, points: simplifyPoints(sh.points, tol, sh.type === "zone") } : sh)));
  };
  const fs: FrontState = { tool, setTool, selectedId: shapeId, setSelectedId: setShapeId, visible: showFront, setVisible: setShowFront, showPrevious, setShowPrevious, drawMode, setDrawMode, detail, setDetail, simplify, view: frontView, setView: setFrontView };
  const onFrontTab = tab === "frontline";
  const drawing = onFrontTab && frontView === "draw";

  // Frontline tools only make sense while drawing on the Frontline tab.
  useEffect(() => {
    if (!drawing) {
      setToolRaw(null);
      setShapeId(null);
    }
  }, [drawing]);

  const center = useCallback(
    (id: number) => {
      const u = s.units.find((x) => x.id === id);
      if (map && u && u.x !== null && u.y !== null) map.panTo([u.y, u.x]);
    },
    [map, s.units],
  );

  const centerPoint = useCallback(
    (id: number) => {
      const p = s.points.find((x) => x.id === id);
      if (map && p) map.panTo([p.y, p.x]);
    },
    [map, s.points],
  );
  const openPoint = useCallback((id: number) => {
    selectPoint(id);
    setTab("points");
  }, []);
  const addPoint = async (x: number, y: number) => {
    const p = await s.createPoint({ type: "objective", name: pointType("objective").label, x, y, vp: 0, control: "contested" });
    if (p) {
      setShowPoints(true);
      openPoint(p.id);
    }
  };

  // Placement mode: next map click creates a unit or key point (or moves an existing one).
  useEffect(() => {
    if (!map || !placing) return;
    const container = map.getContainer();
    container.style.cursor = "copy";
    const onClick = async (e: L.LeafletMouseEvent) => {
      const x = Math.round(e.latlng.lng * 10) / 10;
      const y = Math.round(e.latlng.lat * 10) / 10;
      setPlacingRaw(null);
      if (placing.kind === "new") {
        const u = await s.createUnit({ side: placing.side, x, y, template_id: placing.templateId });
        if (u) {
          s.select(u.id);
          setVisibleSides((v) => new Set(v).add(placing.side));
        }
      } else if (placing.kind === "newPoint") {
        await addPoint(x, y);
      } else if (placing.kind === "movePoint") {
        await s.updatePoint(placing.pointId, { x, y });
      } else {
        await s.updateUnit(placing.unitId, { x, y });
      }
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setPlacingRaw(null);
    map.on("click", onClick);
    const cancel = () => setPlacingRaw(null);
    map.on("contextmenu", cancel);
    document.addEventListener("keydown", onKey);
    return () => {
      container.style.cursor = "";
      map.off("click", onClick);
      map.off("contextmenu", cancel);
      document.removeEventListener("keydown", onKey);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [map, placing]);

  /** From the Operation view: open a key point in the side panel and pan the map to it. */
  const showPointOnMap = (id: number) => {
    setView("map");
    setShowPoints(true);
    openPoint(id);
    requestAnimationFrame(() => {
      map?.invalidateSize();
      centerPoint(id);
    });
  };

  const showTab = useCallback((t: Tab) => setTab(t), []);

  // Leaflet measured a hidden container while the Operation view was up: re-measure when the map comes back.
  useEffect(() => {
    if (onMap) map?.invalidateSize();
    else {
      setPlacingRaw(null);
      setToolRaw(null);
      startMeasure("off");
    }
  }, [onMap, map, startMeasure]);

  /** From the Operation view: open a unit in the side panel and pan the map to it. */
  const showUnitOnMap = (id: number) => {
    setView("map");
    s.select(id);
    setTab("orbat");
    requestAnimationFrame(() => {
      map?.invalidateSize();
      center(id);
    });
  };

  const startDraw = (t: DrawTool) => {
    setTab("frontline");
    setFrontView("draw");
    setTool(t);
  };

  // Right-click on empty map / a frontline shape. Reads current state through a ref so the listener is attached once.
  const onContext = (e: L.LeafletMouseEvent) => {
    if (!map || measure.mode !== "off" || tool || placing) return; // an active tool owns the right-click
    const x = Math.round(e.latlng.lng);
    const y = Math.round(e.latlng.lat);
    const items: MenuItem[] = [];

    const shape = front ? hitTestShape(map, front.shapes, e.latlng) : null;
    if (front && shape) {
      const patch = (p: Partial<typeof shape>) => s.saveShapes(front.id, front.shapes.map((sh) => (sh.id === shape.id ? { ...sh, ...p } : sh)));
      items.push({ header: `${KIND_LABEL[shape.kind]}${shape.label ? ` — ${shape.label}` : ""}` });
      items.push({ label: "Select and reshape", onClick: () => { setTab("frontline"); setFrontView("draw"); setShapeId(shape.id); } });
      if (shape.type === "zone") {
        for (const k of ["friend", "hostile", "contested"] as ShapeKind[]) {
          if (k !== shape.kind) items.push({ label: `Change to ${midSentence(KIND_LABEL[k])}`, onClick: () => patch({ kind: k }) });
        }
      }
      items.push({ label: "Rename…", onClick: () => { const v = prompt("Label for this shape", shape.label); if (v !== null) patch({ label: v.trim() }); } });
      items.push({ label: "Delete shape", danger: true, onClick: () => { s.saveShapes(front.id, front.shapes.filter((sh) => sh.id !== shape.id)); setShapeId(null); } });
      items.push({ separator: true });
    }

    items.push({ header: `Add unit here  (${x}, ${y})` });
    for (const side of SIDES) {
      items.push({
        label: SIDE_LABEL[side],
        onClick: async () => {
          const u = await s.createUnit({ side, x, y });
          if (u) {
            s.select(u.id);
            setVisibleSides((v) => new Set(v).add(side));
            setTab("orbat");
          }
        },
      });
    }

    if (s.templates.length > 0) {
      items.push({ separator: true }, { header: "Add from template here" });
      for (const t of s.templates) {
        items.push({
          label: `${t.name} (${SIDE_LABEL[t.side]})`,
          onClick: async () => {
            const u = await s.createUnit({ side: t.side, x, y, template_id: t.id });
            if (u) {
              s.select(u.id);
              setVisibleSides((v) => new Set(v).add(t.side));
              setTab("orbat");
            }
          },
        });
      }
    }

    items.push({ separator: true }, { header: "Key point" }, { label: "Add key point here", onClick: () => void addPoint(x, y) });

    items.push({ separator: true }, { header: "Frontline" });
    if (front) {
      for (const d of DRAW_TOOLS) items.push({ label: `Draw ${midSentence(d.label)}`, onClick: () => startDraw(d.tool) });
    } else {
      items.push({ label: "Create a frontline snapshot first…", onClick: () => setTab("frontline") });
    }

    items.push(
      { separator: true },
      { header: "Measure" },
      { label: "Measure distance from here", onClick: () => startMeasure("path", e.latlng) },
      { label: "Bearing from here", onClick: () => startMeasure("bearing", e.latlng) },
      { label: "Copy coordinates", onClick: () => void navigator.clipboard?.writeText(`${x}, ${y}`) },
    );
    setMenu({ x: e.containerPoint.x, y: e.containerPoint.y, items });
  };
  const contextRef = useRef(onContext);
  contextRef.current = onContext;
  useEffect(() => {
    if (!map) return;
    const h = (e: L.LeafletMouseEvent) => contextRef.current(e);
    map.on("contextmenu", h);
    return () => void map.off("contextmenu", h);
  }, [map]);

  const closeMenu = useCallback(() => setMenu(null), []);

  const ui = useMemo(
    () => ({
      openMenu: (items: MenuItem[], at: { x: number; y: number }) => setMenu({ ...at, items }),
      showTab,
      placing,
      setPlacing,
      center,
      visibleSides,
      toggleSide: (side: Side) =>
        setVisibleSides((v) => {
          const n = new Set(v);
          if (n.has(side)) n.delete(side);
          else n.add(side);
          return n;
        }),
      selectedPointId,
      selectPoint,
      openPoint,
      centerPoint,
    }),
    [placing, setPlacing, showTab, center, visibleSides, selectedPointId, openPoint, centerPoint],
  );

  const selected = s.units.find((u) => u.id === s.selectedId) ?? null;
  const placingBanner = placing
    ? placing.kind === "new"
      ? `Click the map to place a ${SIDE_LABEL[placing.side]} ${placing.templateId !== undefined ? `"${s.templates.find((t) => t.id === placing.templateId)?.name}"` : "unit"} — Esc or right-click to cancel`
      : placing.kind === "newPoint" ? "Click the map to place the key point — Esc or right-click to cancel"
      : placing.kind === "movePoint" ? "Click the map to set the key point's position — Esc or right-click to cancel"
      : "Click the map to set the unit's position — Esc or right-click to cancel"
    : null;
  const idleHint = drawing && front && front.shapes.length === 0 && !tool && !placingBanner;

  return (
    <UiCtx.Provider value={ui}>
      <div className="app">
        <div className={`view-switch${onMap ? " on-map" : ""}`} role="tablist" aria-label="View">
          <button role="tab" aria-selected={onMap} className={onMap ? "active" : ""} onClick={() => setView("map")}>Map</button>
          <button role="tab" aria-selected={!onMap} className={!onMap ? "active" : ""} onClick={() => setView("operation")}>Operation</button>
        </div>
        {!onMap && <OperationView onShowUnit={showUnitOnMap} onShowPoint={showPointOnMap} />}
        <div className="map-area" hidden={!onMap}>
          <GameMap key={operation.map_id} mapDef={getMap(operation.map_id)} onReady={(m) => setMap(m)} measure={measure} onMeasureMode={startMeasure}>
            {placingBanner && <div className="banner">{placingBanner}</div>}
            {idleHint && <div className="banner">Nothing drawn yet — choose a shape in the panel (or right-click the map), then click points on the map</div>}
            {tool && (
              <div className="hud">
                <div className="hud-row">
                  <span className="swatch" style={{ background: SHAPE_COLOR[tool.kind] }} />
                  <b>Drawing {midSentence(DRAW_TOOLS.find((d) => d.tool.kind === tool.kind)?.label ?? "")}</b>
                  <span>· {drawCount} point{drawCount === 1 ? "" : "s"}</span>
                  <DrawModeSwitch fs={fs} />
                </div>
                <div className="hud-row">
                  <button disabled={drawCount === 0} onClick={() => drawControl.current?.undo()}>↶ Undo {drawMode === "freehand" ? "stroke" : "point"}</button>
                  <button className="primary" disabled={drawCount < MIN_POINTS[tool.type]} onClick={() => drawControl.current?.finish()}>✔ Finish</button>
                  <button onClick={() => setTool(null)}>✕ Cancel</button>
                </div>
                <small>
                  {drawMode === "freehand"
                    ? "Press and drag to trace — release and the stroke becomes points · hold Space to pan · Enter or Finish when done"
                    : `Click to add points (${drawCount < MIN_POINTS[tool.type] ? `need ${MIN_POINTS[tool.type] - drawCount} more` : "ready to finish"}) · double-click or Enter finishes${tool.type === "zone" ? " · click the first point to close" : ""}`}
                </small>
              </div>
            )}
            {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}
          </GameMap>
          <FrontlineLayer
            map={map}
            frontline={front}
            previous={previous}
            visible={showFront}
            showPrevious={showPrevious && drawing}
            editing={drawing}
            tool={drawing ? tool : null}
            selectedId={shapeId}
            drawMode={drawMode}
            detailPx={detail}
            controlRef={drawControl}
            onProgress={setDrawCount}
            onSelect={setShapeId}
            onChange={(shapes) => front && s.saveShapes(front.id, shapes)}
            onToolDone={() => setToolRaw(null)}
          />
          <PointLayer map={map} visible={showPoints} interactive={!placing && !tool && measure.mode === "off"} />
          <UnitLayer map={map} visibleSides={visibleSides} />
        </div>
        <aside className="panel" hidden={!onMap}>
          <div className="opbar">
            <div className="grow">
              <b title={operation.name}>{operation.name}</b>
              <small>{mapName(operation.map_id)}</small>
            </div>
            <button onClick={switchOperation}>Switch operation</button>
          </div>
          <nav className="tabs">
            <button className={tab === "situation" ? "active" : ""} onClick={() => setTab("situation")}>Situation</button>
            <button className={tab === "orbat" ? "active" : ""} onClick={() => setTab("orbat")}>ORBAT</button>
            <button className={tab === "vehicles" ? "active" : ""} onClick={() => setTab("vehicles")}>Vehicles</button>
            <button className={tab === "frontline" ? "active" : ""} onClick={() => setTab("frontline")}>Frontline</button>
            <button className={tab === "points" ? "active" : ""} onClick={() => setTab("points")}>Points</button>
          </nav>
          {s.error && (
            <div className="error" onClick={s.clearError}>{s.error} <small>(click to dismiss)</small></div>
          )}
          <div className="panel-body">
            {tab === "situation" ? <SituationPanel /> : tab === "points" ? <PointsPanel visible={showPoints} setVisible={setShowPoints} /> : tab === "frontline" ? <FrontlinePanel fs={fs} /> : tab === "vehicles" ? <VehicleLibrary /> : selected ? <UnitEditor key={selected.id} unit={selected} /> : <OrbatList />}
          </div>
        </aside>
        {s.orbatViewId !== null && <OrbatModal unitId={s.orbatViewId} onClose={() => s.openOrbat(null)} />}
      </div>
    </UiCtx.Provider>
  );
}
