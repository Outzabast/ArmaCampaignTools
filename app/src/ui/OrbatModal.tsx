import { useStore } from "../store";
import { addTotals, emptyTotals, rolledVehicles, personnelTotal, type Totals, type VehicleRow } from "../orbat/rollup";
import { SIDE_LABEL, type Unit } from "../types";
import { Modal, SymbolImg } from "./common";

function Row({ unit, depth, onPick }: { unit: Unit; depth: number; onPick: (id: number) => void }) {
  const s = useStore();
  const t = s.tree.rolled.get(unit.id)!;
  const kids = s.tree.children.get(unit.id) ?? [];
  return (
    <>
      <tr className={s.selectedId === unit.id ? "selected" : ""} onClick={() => onPick(unit.id)}>
        <td style={{ paddingLeft: 8 + depth * 18 }}>
          <SymbolImg sidc={unit.sidc} size={22} /> {unit.name}
        </td>
        <td className="num ok">{t.active}</td>
        <td className="num warn">{t.wounded}</td>
        <td className="num bad">{t.kia}</td>
        <td className="num muted">{t.mia}</td>
        <td className="num ok">{t.vOp}</td>
        <td className="num warn">{t.vDmg}</td>
        <td className="num bad">{t.vKia}</td>
        <td className="num muted">{t.vAbn}</td>
        <td className="num bad">{t.vCap}</td>
      </tr>
      {kids.map((k) => <Row key={k.id} unit={k} depth={depth + 1} onPick={onPick} />)}
    </>
  );
}

/** Personnel and vehicle counts for one or more formations and all their subordinates, rolled up per row. */
export function OrbatTable({ roots, onPick }: { roots: Unit[]; onPick: (id: number) => void }) {
  const s = useStore();
  const t = roots.reduce<Totals>((a, r) => addTotals(a, s.tree.rolled.get(r.id) ?? emptyTotals()), emptyTotals());
  return (
    <table className="orbat-table">
      <thead>
        <tr>
          <th rowSpan={2}>Unit</th>
          <th colSpan={4}>Personnel</th>
          <th colSpan={5}>Vehicles</th>
        </tr>
        <tr>
          <th>Active</th><th>Wounded</th><th>KIA</th><th>MIA</th>
          <th>Oper.</th><th>Damaged</th><th>Destroyed</th><th>Aband.</th><th>Captured</th>
        </tr>
      </thead>
      <tbody>
        {roots.map((r) => <Row key={r.id} unit={r} depth={0} onPick={onPick} />)}
      </tbody>
      <tfoot>
        <tr>
          <td>Total ({personnelTotal(t)} personnel)</td>
          <td className="num ok">{t.active}</td><td className="num warn">{t.wounded}</td>
          <td className="num bad">{t.kia}</td><td className="num muted">{t.mia}</td>
          <td className="num ok">{t.vOp}</td><td className="num warn">{t.vDmg}</td><td className="num bad">{t.vKia}</td>
          <td className="num muted">{t.vAbn}</td><td className="num bad">{t.vCap}</td>
        </tr>
      </tfoot>
    </table>
  );
}

export function VehicleTypeTable({ rows }: { rows: VehicleRow[] }) {
  return (
    <table className="orbat-table">
      <thead><tr><th>Type</th><th>Class</th><th>Oper.</th><th>Damaged</th><th>Destroyed</th><th>Aband.</th><th>Captured</th></tr></thead>
      <tbody>
        {rows.map((r) => (
          <tr key={r.type.id} className="static">
            <td>{r.type.name}</td>
            <td><span className={`cat cat-${r.type.category}`}>{r.type.category}</span></td>
            <td className="num ok">{r.operational}</td>
            <td className="num warn">{r.damaged}</td>
            <td className="num bad">{r.destroyed}</td>
            <td className="num muted">{r.abandoned}</td>
            <td className="num bad">{r.captured}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Full ORBAT for one formation: the unit that was double-clicked on the map is the root. */
export function OrbatModal({ unitId, onClose }: { unitId: number; onClose: () => void }) {
  const s = useStore();
  const root = s.units.find((u) => u.id === unitId);
  if (!root) return null;
  const vehicles = rolledVehicles(s.tree, root.id, s.unitVehicles, s.vehicleTypes);

  return (
    <Modal title={`ORBAT — ${root.name} (${SIDE_LABEL[root.side]})`} onClose={onClose} wide>
      <OrbatTable roots={[root]} onPick={s.select} />
      {vehicles.length > 0 && (
        <>
          <h4>Vehicles by type</h4>
          <VehicleTypeTable rows={vehicles} />
        </>
      )}
      <small className="hint">Click a row to edit that unit in the side panel.</small>
    </Modal>
  );
}
