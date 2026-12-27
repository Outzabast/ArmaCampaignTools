import { useLayoutEffect, useRef, useState } from "react";
import { personnelTotal, vehicleTotal } from "../orbat/rollup";
import { useStore } from "../store";
import { SIDE_LABEL, type Side, type Unit } from "../types";
import { Modal, SIDE_COLOR, SymbolImg } from "./common";

/** Subordinates without their own subordinates are stacked in columns of this many, to keep the chart narrow. */
const STACK = 8;
const MIN_SCALE = 0.25;
const MAX_SCALE = 1.5;

interface NodeProps {
  unit: Unit;
  collapsed: Set<number>;
  toggle: (id: number) => void;
  onPick: (id: number) => void;
}

function Box({ unit, collapsed, toggle, onPick }: NodeProps) {
  const { tree } = useStore();
  const t = tree.rolled.get(unit.id)!;
  const pers = personnelTotal(t);
  const veh = vehicleTotal(t);
  const kids = tree.children.get(unit.id)?.length ?? 0;
  return (
    <div className="oc-box" style={{ borderTopColor: SIDE_COLOR[unit.side] }}>
      <button className="oc-unit" title="Open on the map" onClick={() => onPick(unit.id)}>
        <span className="oc-sym"><SymbolImg sidc={unit.sidc} size={26} /></span>
        <b>{unit.name}</b>
        <small>
          {pers + veh === 0 ? "No strength set" : [pers > 0 && `${t.active}/${pers} pers`, veh > 0 && `${t.vOp}/${veh} veh`].filter(Boolean).join(" · ")}
        </small>
      </button>
      {kids > 0 && (
        <button className="oc-toggle" aria-expanded={!collapsed.has(unit.id)} title={collapsed.has(unit.id) ? "Show subordinates" : "Hide subordinates"} onClick={() => toggle(unit.id)}>
          {collapsed.has(unit.id) ? `+${kids}` : "−"}
        </button>
      )}
    </div>
  );
}

function Branch(p: NodeProps) {
  const { tree } = useStore();
  const kids = p.collapsed.has(p.unit.id) ? [] : (tree.children.get(p.unit.id) ?? []);
  const isLeaf = (u: Unit) => !tree.children.get(u.id)?.length;
  const leaves = kids.filter(isLeaf);
  const stacks = Array.from({ length: Math.ceil(leaves.length / STACK) }, (_, i) => leaves.slice(i * STACK, (i + 1) * STACK));
  return (
    <div className="oc-branch">
      <Box {...p} />
      {kids.length > 0 && (
        <div className="oc-kids">
          {stacks.map((stack) => (
            <div key={`s${stack[0].id}`} className="oc-sub oc-stack">
              {stack.map((u) => <div key={u.id} className="oc-leaf"><Box {...p} unit={u} /></div>)}
            </div>
          ))}
          {kids.filter((u) => !isLeaf(u)).map((u) => <div key={u.id} className="oc-sub"><Branch {...p} unit={u} /></div>)}
        </div>
      )}
    </div>
  );
}

interface Props {
  sides: Side[];
  side: Side;
  setSide: (s: Side) => void;
  onPick: (unitId: number) => void;
  onClose: () => void;
}

/** Full-window organisation chart of one side: symbols joined by command lines, with current strength. */
export function OrbatChart({ sides, side, setSide, onPick, onClose }: Props) {
  const { tree } = useStore();
  const [collapsed, setCollapsed] = useState<Set<number>>(new Set());
  const [scale, setScale] = useState(1);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const view = useRef<HTMLDivElement>(null);
  const chart = useRef<HTMLDivElement>(null);
  const roots = (tree.children.get(null) ?? []).filter((u) => u.side === side);

  const clamp = (n: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, n));
  const fit = () => {
    const v = view.current;
    const c = chart.current;
    if (v && c && c.offsetWidth && c.offsetHeight) setScale(clamp(Math.min(1, v.clientWidth / c.offsetWidth, v.clientHeight / c.offsetHeight)));
  };
  // A CSS transform doesn't change layout, so the scroll area is sized from the chart's natural size.
  useLayoutEffect(() => {
    const c = chart.current;
    if (!c) return;
    const measure = () => setSize({ w: c.offsetWidth, h: c.offsetHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(c);
    return () => ro.disconnect();
  }, []);
  useLayoutEffect(fit, [side]);

  const toggle = (id: number) =>
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <Modal title="ORBAT chart" onClose={onClose} full>
      <div className="oc-bar">
        <div className="seg">
          {sides.map((sd) => <button key={sd} className={sd === side ? "active" : ""} onClick={() => setSide(sd)}>{SIDE_LABEL[sd]}</button>)}
        </div>
        <span className="hint">Click a unit to open it on the map. Use − to fold a formation.</span>
        <div className="oc-zoom">
          <button aria-label="Zoom out" onClick={() => setScale((z) => clamp(z / 1.2))}>−</button>
          <span>{Math.round(scale * 100)}%</span>
          <button aria-label="Zoom in" onClick={() => setScale((z) => clamp(z * 1.2))}>+</button>
          <button onClick={fit}>Fit</button>
        </div>
      </div>
      <div className="oc-view" ref={view}>
        <div className="oc-sizer" style={{ width: size.w * scale, height: size.h * scale }}>
          <div className="oc-chart" ref={chart} style={{ transform: `scale(${scale})` }}>
            {roots.map((u) => <Branch key={u.id} unit={u} collapsed={collapsed} toggle={toggle} onPick={onPick} />)}
            {roots.length === 0 && <p className="muted">No units on this side.</p>}
          </div>
        </div>
      </div>
    </Modal>
  );
}
