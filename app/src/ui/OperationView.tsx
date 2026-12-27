import { useState } from "react";
import { useOperation } from "../opContext";
import { mapName } from "../map/config";
import { addTotals, emptyTotals, personnelTotal, rolledVehicles, vehicleTotal, type Totals, type VehicleRow } from "../orbat/rollup";
import { pointType } from "../orbat/points";
import { useStore } from "../store";
import { SIDES, SIDE_LABEL, type Side, type Unit } from "../types";
import { SIDE_COLOR } from "./common";
import { OrbatChart } from "./OrbatChart";
import { ControlSelect, PointImg, VictoryPoints } from "./PointsPanel";
import { OrbatTable, VehicleTypeTable } from "./OrbatModal";
import { SituationPanel } from "./SituationPanel";
import { SITREP_SIDES, SideSitrep, snapshotName } from "./SitrepPanel";

/** Whole-operation overview: background, each side's strength and losses, SITREPs for a snapshot, and full ORBATs. */
export function OperationView({ onShowUnit, onShowPoint }: { onShowUnit: (unitId: number) => void; onShowPoint: (pointId: number) => void }) {
  const s = useStore();
  const { operation } = useOperation();
  const front = s.activeFront;
  const idx = front ? s.frontlines.findIndex((f) => f.id === front.id) : -1;
  const previous = idx > 0 ? s.frontlines[idx - 1] : null;

  const roots = (side: Side) => (s.tree.children.get(null) ?? []).filter((u) => u.side === side);
  // Friendly and hostile always show; neutral / unknown only once they have units.
  const sides = SIDES.filter((side) => SITREP_SIDES.includes(side) || roots(side).length > 0);

  const [chartSide, setChartSide] = useState<Side | null>(null);

  return (
    <>
    <div className="opview">
      {/* Solid strip behind the floating Map / Operation switch, so scrolled content doesn't run under it. */}
      <div className="opview-topbar" />
      <header className="opview-head">
        <div>
          <h1>{operation.name}</h1>
          <small>
            {mapName(operation.map_id)} · {s.units.length} unit{s.units.length === 1 ? "" : "s"} · {s.frontlines.length} snapshot
            {s.frontlines.length === 1 ? "" : "s"}
          </small>
        </div>
        <Alliances />
        <button className="primary" onClick={() => setChartSide(sides[0])}>View ORBAT chart</button>
      </header>

      <section className="opview-section">
        <h2>Forces &amp; casualties</h2>
        <div className="opview-grid">
          {sides.map((side) => <StrengthCard key={side} side={side} roots={roots(side)} />)}
        </div>
      </section>

      <section className="opview-section">
        <div className="opview-section-head">
          <h2>Current situation</h2>
          {s.frontlines.length > 0 && (
            <label>
              Snapshot{" "}
              <select value={front?.id} onChange={(e) => s.setActiveFront(Number(e.target.value))}>
                {[...s.frontlines].reverse().map((f, i) => (
                  <option key={f.id} value={f.id}>
                    {snapshotName(f)} · {new Date(f.taken_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}
                    {i === 0 ? " (latest)" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        {front ? (
          <div className="opview-grid">
            {SITREP_SIDES.map((side) => (
              <SideSitrep key={`${front.id}.${side}`} front={front} previous={previous} side={side} />
            ))}
          </div>
        ) : (
          <p className="muted">No frontline snapshots yet. Create one on the Map view's Frontline tab, then each side can file a SITREP for it.</p>
        )}
      </section>

      <section className="opview-section">
        <h2>Victory points &amp; key points{front && ` — ${snapshotName(front)}`}</h2>
        {s.points.length > 0 ? (
          <>
            <VictoryPoints />
            <table className="orbat-table points-table">
              <thead><tr><th>Key point</th><th>Type</th><th>Controlled by</th><th>Victory points</th></tr></thead>
              <tbody>
                {s.points.map((p) => (
                  <tr key={p.id} title="Open on the map" onClick={() => onShowPoint(p.id)}>
                    <td><PointImg point={p} size={20} /> {p.name}</td>
                    <td>{pointType(p.type).label}</td>
                    <td><ControlSelect point={p} /></td>
                    <td>{p.vp || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        ) : (
          <p className="muted">No key points yet. Add them on the Map view's Points tab.</p>
        )}
      </section>

      <section className="opview-section">
        <details className="opview-background">
          <summary><h2>Background{operation.situation ? "" : " (not written yet)"}</h2></summary>
          <SituationPanel />
        </details>
      </section>

      <section className="opview-section">
        <h2>ORBAT</h2>
        <small className="hint opview-hint">Click a unit to open it on the map.</small>
        {sides.map((side) => <SideOrbat key={side} side={side} roots={roots(side)} onPick={onShowUnit} onChart={() => setChartSide(side)} />)}
      </section>
    </div>
    {chartSide && <OrbatChart sides={sides} side={chartSide} setSide={setChartSide} onPick={onShowUnit} onClose={() => setChartSide(null)} />}
    </>
  );
}

const PAIRS: [Side, Side][] = [["friend", "neutral"], ["hostile", "neutral"], ["friend", "hostile"]];
const pairKey = (p: [Side, Side]) => [...p].sort().join("+");

/** Which sides fight together. Allied units are shown in full to their partners in the commander (MCP) tools. */
function Alliances() {
  const { operation, saveAlliances } = useOperation();
  const [error, setError] = useState<string | null>(null);
  const current = new Set(operation.alliances.map(pairKey));
  const toggle = async (p: [Side, Side]) => {
    const next = PAIRS.filter((q) => (pairKey(q) === pairKey(p) ? !current.has(pairKey(q)) : current.has(pairKey(q))));
    try {
      await saveAlliances(next);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="alliances" title="Allied sides see each other's units in full in the commander tools">
      <span className="muted">Allied</span>
      {PAIRS.map((p) => (
        <label key={pairKey(p)} className={current.has(pairKey(p)) ? "on" : ""}>
          <input type="checkbox" checked={current.has(pairKey(p))} onChange={() => void toggle(p)} />
          {SIDE_LABEL[p[0]]} + {SIDE_LABEL[p[1]]}
        </label>
      ))}
      {error && <span className="bad">{error}</span>}
    </div>
  );
}

function sideTotals(s: ReturnType<typeof useStore>, roots: Unit[]): Totals {
  return roots.reduce<Totals>((a, r) => addTotals(a, s.tree.rolled.get(r.id) ?? emptyTotals()), emptyTotals());
}

/** One bar split into segments, sized by share of the total. */
function StackBar({ parts }: { parts: { value: number; className: string; label: string }[] }) {
  const total = parts.reduce((a, p) => a + p.value, 0);
  return (
    <div className="stackbar" role="img" aria-label={parts.map((p) => `${p.label} ${p.value}`).join(", ")}>
      {total > 0 && parts.map((p) => p.value > 0 && <span key={p.label} className={p.className} style={{ flexGrow: p.value }} title={`${p.label}: ${p.value}`} />)}
    </div>
  );
}

const pct = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 100) : 0);

function StrengthCard({ side, roots }: { side: Side; roots: Unit[] }) {
  const s = useStore();
  const t = sideTotals(s, roots);
  const pers = personnelTotal(t);
  const veh = vehicleTotal(t);
  return (
    <div className="strength-card" style={{ borderTopColor: SIDE_COLOR[side] }}>
      <h3>{SIDE_LABEL[side]}</h3>
      {pers + veh === 0 ? (
        <p className="muted">No units yet.</p>
      ) : (
        <>
          <div className="strength-row">
            <div className="strength-head">
              <span>Personnel</span>
              <b>{t.active}</b>
              <small className="muted"> / {pers} active ({pct(t.active, pers)}%)</small>
            </div>
            <StackBar
              parts={[
                { value: t.active, className: "bg-ok", label: "Active" },
                { value: t.wounded, className: "bg-warn", label: "Wounded" },
                { value: t.kia, className: "bg-bad", label: "KIA" },
                { value: t.mia, className: "bg-dim", label: "MIA" },
              ]}
            />
            <div className="strength-stats">
              <span><b className="warn">{t.wounded}</b> wounded</span>
              <span><b className="bad">{t.kia}</b> KIA</span>
              <span><b className="muted">{t.mia}</b> MIA</span>
            </div>
          </div>
          <div className="strength-row">
            <div className="strength-head">
              <span>Vehicles</span>
              <b>{t.vOp}</b>
              <small className="muted"> / {veh} operational ({pct(t.vOp, veh)}%)</small>
            </div>
            <StackBar
              parts={[
                { value: t.vOp, className: "bg-ok", label: "Operational" },
                { value: t.vDmg, className: "bg-warn", label: "Damaged" },
                { value: t.vKia, className: "bg-bad", label: "Destroyed" },
                { value: t.vAbn, className: "bg-dim", label: "Abandoned" },
                { value: t.vCap, className: "bg-cap", label: "Captured" },
              ]}
            />
            <div className="strength-stats">
              <span><b className="warn">{t.vDmg}</b> damaged</span>
              <span><b className="bad">{t.vKia}</b> destroyed</span>
              <span><b className="muted">{t.vAbn}</b> abandoned</span>
              <span><b className="bad">{t.vCap}</b> captured</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** Vehicles of every formation of a side, merged per type. */
function sideVehicles(s: ReturnType<typeof useStore>, roots: Unit[]): VehicleRow[] {
  const byType = new Map<number, VehicleRow>();
  for (const r of roots) {
    for (const row of rolledVehicles(s.tree, r.id, s.unitVehicles, s.vehicleTypes)) {
      const acc = byType.get(row.type.id);
      if (!acc) byType.set(row.type.id, { ...row });
      else for (const k of ["operational", "damaged", "destroyed", "abandoned", "captured"] as const) acc[k] += row[k];
    }
  }
  return [...byType.values()].sort((a, b) => a.type.category.localeCompare(b.type.category) || a.type.name.localeCompare(b.type.name));
}

function SideOrbat({ side, roots, onPick, onChart }: { side: Side; roots: Unit[]; onPick: (id: number) => void; onChart: () => void }) {
  const s = useStore();
  const vehicles = sideVehicles(s, roots);
  return (
    <details className="side-orbat" open style={{ borderLeftColor: SIDE_COLOR[side] }}>
      <summary>
        <b>{SIDE_LABEL[side]}</b> <small className="muted">{roots.length} top-level formation{roots.length === 1 ? "" : "s"}</small>
        {roots.length > 0 && <button className="chart-btn" onClick={(e) => { e.preventDefault(); onChart(); }}>Chart</button>}
      </summary>
      {roots.length === 0 ? (
        <p className="muted">No units.</p>
      ) : (
        <>
          <OrbatTable roots={roots} onPick={onPick} />
          {vehicles.length > 0 && (
            <details className="side-vehicles">
              <summary>Vehicles by type ({vehicles.length})</summary>
              <VehicleTypeTable rows={vehicles} />
            </details>
          )}
        </>
      )}
    </details>
  );
}
