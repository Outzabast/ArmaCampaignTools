import { useStore } from "../store";
import { useUi } from "./common";
import { POINT_CONTROLS, POINT_TYPES, SCORING_SIDES, pointSymbol, pointType, victoryPoints } from "../orbat/points";
import { SIDE_LABEL, type MapPoint, type PointControl } from "../types";
import { CONTROL_COLOR, CONTROL_LABEL, Counter, SIDE_COLOR, SymbolImg, TextField } from "./common";
import { snapshotName } from "./SitrepPanel";

export function PointImg({ point, size }: { point: MapPoint; size: number }) {
  const { sidc, options } = pointSymbol(point.type, point.control);
  return <SymbolImg sidc={sidc} size={size} extra={options} />;
}

/** Each side's victory points from the key points it controls in the snapshot shown. */
export function VictoryPoints() {
  const { points } = useStore();
  const score = victoryPoints(points);
  const contested = points.reduce((a, p) => a + (p.control === "contested" ? p.vp : 0), 0);
  return (
    <div className="vp-score">
      {SCORING_SIDES.map((side) => (
        <div key={side} style={{ borderTopColor: SIDE_COLOR[side] }}>
          <span>{SIDE_LABEL[side]}</span>
          <b>{score[side]}</b>
        </div>
      ))}
      <div style={{ borderTopColor: CONTROL_COLOR.contested }} title="Victory points on contested ground: nobody scores them">
        <span>Contested</span>
        <b className="muted">{contested}</b>
      </div>
    </div>
  );
}

export function ControlSelect({ point }: { point: MapPoint }) {
  const s = useStore();
  return (
    <select
      aria-label={`Who controls ${point.name}`}
      className="control-select"
      style={{ borderLeftColor: CONTROL_COLOR[point.control] }}
      value={point.control}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => void s.updatePoint(point.id, { control: e.target.value as PointControl })}
    >
      {POINT_CONTROLS.map((c) => <option key={c} value={c}>{CONTROL_LABEL[c]}</option>)}
    </select>
  );
}

function PointEditor({ point }: { point: MapPoint }) {
  const s = useStore();
  const ui = useUi();
  const groups = [...new Set(POINT_TYPES.map((t) => t.group))];
  return (
    <div className="point-edit">
      <div className="crumbs"><button onClick={() => ui.selectPoint(null)}>← All points</button></div>
      <div className="editor-head">
        <div className="symbtn"><PointImg point={point} size={40} /></div>
        <div className="editor-names">
          <TextField value={point.name} placeholder="Name" onCommit={(name) => name.trim() && s.updatePoint(point.id, { name: name.trim() })} />
          <select aria-label="Type" value={point.type} onChange={(e) => {
            const type = e.target.value;
            // A point still called after its old type follows the new one.
            void s.updatePoint(point.id, point.name === pointType(point.type).label ? { type, name: pointType(type).label } : { type });
          }}>
            {groups.map((g) => (
              <optgroup key={g} label={g}>
                {POINT_TYPES.filter((t) => t.group === g).map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
              </optgroup>
            ))}
          </select>
        </div>
      </div>
      <h4>Controlled by{s.activeFront && <small> · in {snapshotName(s.activeFront)}</small>}</h4>
      <div className="seg control-seg">
        {POINT_CONTROLS.map((c) => (
          <button
            key={c}
            aria-pressed={point.control === c}
            style={point.control === c ? { background: CONTROL_COLOR[c], borderColor: CONTROL_COLOR[c], color: "#111" } : undefined}
            onClick={() => point.control !== c && void s.updatePoint(point.id, { control: c })}
          >
            {CONTROL_LABEL[c]}
          </button>
        ))}
      </div>
      <Counter label="Victory points (0 = none)" value={point.vp} onChange={(vp) => void s.updatePoint(point.id, { vp })} />
      <label className="point-pos">Position<input disabled value={`${Math.round(point.x)}, ${Math.round(point.y)}`} /></label>
      <div className="btnrow">
        <button onClick={() => ui.setPlacing({ kind: "movePoint", pointId: point.id })}>Move on map</button>
        <button onClick={() => ui.centerPoint(point.id)}>Center</button>
      </div>
      <div className="danger">
        <button onClick={() => confirm(`Delete "${point.name}" from every snapshot?`) && void s.deletePoint(point.id)}>Delete point</button>
      </div>
    </div>
  );
}

export function PointsPanel({ visible, setVisible }: { visible: boolean; setVisible: (v: boolean) => void }) {
  const s = useStore();
  const ui = useUi();
  const selected = s.points.find((p) => p.id === ui.selectedPointId);
  const placing = ui.placing?.kind === "newPoint";
  return (
    <div className="points-panel">
      {s.frontlines.length > 0 && (
        <label>
          Snapshot (control is kept per snapshot)
          <select value={s.activeFront?.id} onChange={(e) => s.setActiveFront(Number(e.target.value))}>
            {[...s.frontlines].reverse().map((f, i) => (
              <option key={f.id} value={f.id}>{snapshotName(f)}{i === 0 ? " (latest)" : ""}</option>
            ))}
          </select>
        </label>
      )}
      <VictoryPoints />
      {selected ? (
        <PointEditor key={selected.id} point={selected} />
      ) : (
        <>
          <label className="check">
            <input type="checkbox" checked={visible} onChange={(e) => setVisible(e.target.checked)} /> Show key points on map
          </label>
          <div className="btnrow">
            <button className="primary" onClick={() => ui.setPlacing(placing ? null : { kind: "newPoint" })}>
              {placing ? "Click the map… (cancel)" : "＋ Add key point"}
            </button>
          </div>
          <h4>Key points ({s.points.length})</h4>
          <ul className="kids">
            {s.points.map((p) => (
              <li key={p.id} onClick={() => { ui.selectPoint(p.id); ui.centerPoint(p.id); }}>
                <PointImg point={p} size={18} />
                <span className="grow">{p.name}</span>
                {p.vp > 0 && <small className="muted">{p.vp} VP</small>}
                <ControlSelect point={p} />
              </li>
            ))}
          </ul>
          {s.points.length === 0 && <div className="empty-note">No key points yet. Add towns, bridges, airfields or objectives worth holding.</div>}
        </>
      )}
    </div>
  );
}
