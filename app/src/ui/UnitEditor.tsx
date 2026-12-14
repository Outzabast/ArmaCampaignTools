import { useState } from "react";
import { useStore } from "../store";
import { SIDES, SIDE_LABEL, VEHICLE_CATEGORIES, type Side, type Unit, type VehicleStatus, type VehicleType } from "../types";
import { defaultSidc, withSide } from "../orbat/sidc";
import { canReparent, descendantIds, personnelTotal, vehicleTotal, type Totals, type Tree } from "../orbat/rollup";
import { Counter, SymbolImg, TextField, useUi } from "./common";
import { SymbolPicker } from "./SymbolPicker";
import { TemplateSelect } from "./Templates";
import { VehiclePicker } from "./VehiclePicker";

const VEHICLE_COUNTERS: { status: VehicleStatus; label: string; tone: string }[] = [
  { status: "operational", label: "Operational", tone: "ok" },
  { status: "damaged", label: "Damaged", tone: "warn" },
  { status: "destroyed", label: "Destroyed", tone: "bad" },
  { status: "abandoned", label: "Abandoned", tone: "muted" },
  { status: "captured", label: "Captured", tone: "bad" },
];

export function TotalsLine({ t }: { t: Totals }) {
  return (
    <span className="totals">
      <b title="Personnel active / total">{t.active}/{personnelTotal(t)}</b> pers
      <span className="sep-dot">·</span>
      <b title="Vehicles operational / total">{t.vOp}/{vehicleTotal(t)}</b> veh
    </span>
  );
}

/** Adds vehicles from the shared library. Picking one adds it straight away, so several can be added in a row. */
function AddVehicle({ unit, onDone }: { unit: Unit; onDone: () => void }) {
  const { vehicleTypes, unitVehicles, setUnitVehicle, createVehicleType } = useStore();
  const taken = new Set(unitVehicles.filter((v) => v.unit_id === unit.id).map((v) => v.vehicle_type_id));
  const [count, setCount] = useState(1);
  const [flash, setFlash] = useState<string | null>(null);

  const addType = async (t: VehicleType) => {
    await setUnitVehicle(unit.id, t.id, { operational: count, damaged: 0, destroyed: 0, abandoned: 0, captured: 0 });
    setFlash(`Added ${count} × ${t.name}`);
  };

  return (
    <div className="add-vehicle">
      <div className="row2">
        <label className="inline" title="How many to add when you pick a vehicle">
          Quantity <input type="number" min={1} value={count} onChange={(e) => setCount(Math.max(1, Number(e.target.value) || 1))} />
        </label>
        <span className="add-flash">{flash && <>✔ {flash}</>}</span>
        <button onClick={onDone}>Done</button>
      </div>
      <VehiclePicker
        types={vehicleTypes}
        taken={taken}
        onPick={addType}
        onCreate={async (name, category) => {
          const t = await createVehicleType(name, category);
          if (t) await addType(t);
        }}
      />
    </div>
  );
}

type CasualtyField = "pers_wounded" | "pers_kia" | "pers_mia";

/** Units this one could report to, in ORBAT order and indented by depth. */
function parentOptions(tree: Tree, unit: Unit) {
  const out: { unit: Unit; depth: number }[] = [];
  const walk = (u: Unit, depth: number) => {
    if (u.side !== unit.side || u.id === unit.id) return; // skips the unit's own subtree too
    out.push({ unit: u, depth });
    for (const c of tree.children.get(u.id) ?? []) walk(c, depth + 1);
  };
  for (const root of tree.children.get(null) ?? []) walk(root, 0);
  return out;
}

export function UnitEditor({ unit }: { unit: Unit }) {
  const s = useStore();
  const ui = useUi();
  const [pickSymbol, setPickSymbol] = useState(false);
  const [addingVehicle, setAddingVehicle] = useState(false);
  const [subTemplate, setSubTemplate] = useState<number | null>(null);

  const rolled = s.tree.rolled.get(unit.id)!;
  const kids = s.tree.children.get(unit.id) ?? [];
  // Grouped by class in a fixed order, then by name, so the list never moves while counts are edited
  // (the server can return a unit's vehicles in any order, and an edited row tends to come back last).
  const myVehicles = s.unitVehicles
    .filter((v) => v.unit_id === unit.id)
    .map((v) => ({ v, type: s.vehicleTypes.find((t) => t.id === v.vehicle_type_id)! }))
    .filter((r) => r.type)
    .sort(
      (a, b) =>
        VEHICLE_CATEGORIES.indexOf(a.type.category) - VEHICLE_CATEGORIES.indexOf(b.type.category) ||
        a.type.name.localeCompare(b.type.name) ||
        a.type.id - b.type.id,
    );

  const ancestors: Unit[] = [];
  for (let p = unit.parent_id; p !== null; ) {
    const parent = s.units.find((u) => u.id === p);
    if (!parent) break;
    ancestors.unshift(parent);
    p = parent.parent_id;
  }

  const upd = (patch: Partial<Unit>) => s.updateUnit(unit.id, patch);
  // Casualties come out of (or, when corrected down, go back to) the active count, which never drops below zero.
  const updCasualty = (field: CasualtyField, v: number) =>
    upd({ [field]: v, pers_active: Math.max(0, unit.pers_active - (v - unit[field])) });
  const onMap = unit.x !== null && unit.y !== null;

  const addChild = async () => {
    // Stay on this unit when stamping out a template, so several copies can be added in a row.
    if (subTemplate !== null) {
      await s.createUnit({ side: unit.side, parent_id: unit.id, template_id: subTemplate, sort: kids.length });
      return;
    }
    const child = await s.createUnit({
      side: unit.side,
      parent_id: unit.id,
      name: "New subordinate",
      sidc: withSide(defaultSidc(unit.side), unit.side),
    });
    if (child) s.select(child.id);
  };

  const saveTemplate = () => {
    const n = descendantIds(s.tree, unit.id).length;
    const name = prompt(`Save "${unit.name}"${n ? ` and its ${n} subordinate unit(s)` : ""} as a template named:`, unit.name);
    if (name?.trim()) s.saveTemplate(unit.id, name.trim());
  };

  return (
    <div className="editor">
      <div className="crumbs">
        <button onClick={() => s.select(null)}>← All units</button>
        {ancestors.map((a) => <button key={a.id} onClick={() => s.select(a.id)}>{a.name}</button>)}
      </div>

      <div className="editor-head">
        <button className="symbtn" title="Change symbol" onClick={() => setPickSymbol(true)}>
          <SymbolImg sidc={unit.sidc} size={44} />
        </button>
        <div className="editor-names">
          <TextField value={unit.name} onCommit={(name) => name.trim() && upd({ name: name.trim() })} />
          <TextField value={unit.designation} placeholder="Designation (shown on symbol)" onCommit={(designation) => upd({ designation })} />
        </div>
      </div>

      <div className="row2">
        {unit.parent_id === null ? (
          <label>
            Side
            <select value={unit.side} onChange={(e) => upd({ side: e.target.value as Side })}>
              {SIDES.map((sd) => <option key={sd} value={sd}>{SIDE_LABEL[sd]}</option>)}
            </select>
          </label>
        ) : (
          <label>Side<input disabled value={SIDE_LABEL[unit.side]} /></label>
        )}
        <label>
          Position
          <input disabled value={onMap ? `${Math.round(unit.x!)}, ${Math.round(unit.y!)}` : "not on map"} />
        </label>
      </div>
      <label title="Moves this unit and all its subordinates">
        Reports to
        <select
          value={unit.parent_id ?? ""}
          onChange={(e) => s.moveUnit(unit.id, e.target.value === "" ? null : Number(e.target.value))}
        >
          <option value="">— Top level ({SIDE_LABEL[unit.side]}) —</option>
          {parentOptions(s.tree, unit).map(({ unit: p, depth }) => (
            <option key={p.id} value={p.id} disabled={p.id !== unit.parent_id && !canReparent(s.tree, unit, p)}>
              {"\u00a0\u00a0".repeat(depth)}{p.name}
            </option>
          ))}
        </select>
      </label>
      <div className="btnrow">
        <button onClick={() => ui.setPlacing({ kind: "existing", unitId: unit.id })}>{onMap ? "Move on map" : "Place on map"}</button>
        {onMap && <button onClick={() => ui.center(unit.id)}>Center</button>}
        {onMap && <button onClick={() => upd({ x: null, y: null })}>Remove from map</button>}
        <button onClick={() => s.openOrbat(unit.id)}>View ORBAT</button>
        <button title="Save this unit and all its subordinates for reuse" onClick={saveTemplate}>Save as template</button>
      </div>

      <h4>Personnel <small>{kids.length > 0 && <>(subtree: {rolled.active}/{personnelTotal(rolled)} active)</>}</small></h4>
      <div className="counters">
        <Counter label="Active" tone="ok" value={unit.pers_active} onChange={(v) => upd({ pers_active: v })} />
        <Counter label="Wounded" tone="warn" value={unit.pers_wounded} onChange={(v) => updCasualty("pers_wounded", v)} />
        <Counter label="KIA" tone="bad" value={unit.pers_kia} onChange={(v) => updCasualty("pers_kia", v)} />
        <Counter label="MIA" tone="muted" value={unit.pers_mia} onChange={(v) => updCasualty("pers_mia", v)} />
      </div>

      <h4>Vehicles <small>{kids.length > 0 && <>(subtree: {rolled.vOp}/{vehicleTotal(rolled)} operational)</>}</small></h4>
      {myVehicles.length > 0 && (
        <div className="vehicle-list">
          {myVehicles.map(({ v, type }, i) => (
            <div key={type.id}>
              {(i === 0 || myVehicles[i - 1].type.category !== type.category) && (
                <div className="vehicle-group">
                  {type.category} <small>({myVehicles.filter((r) => r.type.category === type.category).length})</small>
                </div>
              )}
              <div className="vehicle">
                <div className="vehicle-name">
                  <b>{type.name}</b>
                  <button className="x" title="Remove from unit" onClick={() => s.removeUnitVehicle(unit.id, type.id)}>✕</button>
                </div>
                <div className="counters three">
                  {VEHICLE_COUNTERS.map((c) => (
                    <Counter key={c.status} label={c.label} tone={c.tone} value={v[c.status]} onChange={(n) => s.setUnitVehicle(unit.id, type.id, { ...v, [c.status]: n })} />
                  ))}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      {addingVehicle ? <AddVehicle unit={unit} onDone={() => setAddingVehicle(false)} /> : <button onClick={() => setAddingVehicle(true)}>＋ Add vehicle</button>}

      <h4>Subordinates ({kids.length})</h4>
      <ul className="kids">
        {kids.map((k) => (
          <li key={k.id} onClick={() => s.select(k.id)}>
            <SymbolImg sidc={k.sidc} size={20} /> <span className="grow">{k.name}</span> <TotalsLine t={s.tree.rolled.get(k.id)!} />
          </li>
        ))}
      </ul>
      <div className="btnrow">
        <button onClick={addChild}>＋ Add subordinate</button>
        <TemplateSelect value={subTemplate} onChange={setSubTemplate} />
      </div>

      <h4>Notes</h4>
      <TextField multiline value={unit.notes} placeholder="Notes…" onCommit={(notes) => upd({ notes })} />

      <div className="danger">
        <button
          onClick={() => {
            const n = kids.length;
            if (confirm(n ? `Delete "${unit.name}" and its ${n} subordinate unit(s)?` : `Delete "${unit.name}"?`)) s.deleteUnit(unit.id);
          }}
        >
          Delete unit
        </button>
      </div>

      {pickSymbol && <SymbolPicker side={unit.side} sidc={unit.sidc} onSave={(sidc) => upd({ sidc })} onClose={() => setPickSymbol(false)} />}
    </div>
  );
}
