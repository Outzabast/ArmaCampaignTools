import { useEffect, useRef } from "react";
import L from "leaflet";
import { useStore } from "../store";
import { symbolImage } from "../orbat/sidc";
import { POINT_CONTROLS, pointSymbol } from "../orbat/points";
import { CONTROL_LABEL, useUi } from "../ui/common";
import type { MapPoint } from "../types";
import { escapeHtml } from "./UnitLayer";

const PANE = "points";
const SIZE = 24;

function makeIcon(p: MapPoint, selected: boolean) {
  const { sidc, options } = pointSymbol(p.type, p.control);
  const img = symbolImage(sidc, { size: SIZE, extra: options });
  const vp = p.vp > 0 ? `<span class="point-vp">${p.vp} VP</span>` : "";
  return L.divIcon({
    className: `unit-marker point-marker${selected ? " selected" : ""}`,
    iconSize: [img.width, img.height],
    iconAnchor: [img.anchor.x, img.anchor.y],
    html: `<img src="${img.uri}" width="${img.width}" height="${img.height}" draggable="false"><span class="unit-label">${escapeHtml(p.name)}${vp}</span>`,
  });
}

interface Props {
  map: L.Map | null;
  visible: boolean;
  /** False while a map tool (draw, measure, place) is active, so its clicks go through to the map. */
  interactive: boolean;
}

/** Key points, under the unit markers. They only move through "Move on map", so a stray drag can't shift one. */
export function PointLayer({ map, visible, interactive }: Props) {
  const s = useStore();
  const ui = useUi();

  const openMenu = (p: MapPoint, e: L.LeafletMouseEvent) => {
    ui.selectPoint(p.id);
    ui.openMenu(
      [
        { header: `${p.name} — ${CONTROL_LABEL[p.control]}` },
        ...POINT_CONTROLS.filter((c) => c !== p.control).map((c) => ({ label: `Set control: ${CONTROL_LABEL[c]}`, onClick: () => void s.updatePoint(p.id, { control: c }) })),
        { separator: true },
        { label: "Edit details", onClick: () => ui.openPoint(p.id) },
        { label: "Move to another position…", onClick: () => ui.setPlacing({ kind: "movePoint", pointId: p.id }) },
        { separator: true },
        { label: "Delete point…", danger: true, onClick: () => confirm(`Delete "${p.name}" from every snapshot?`) && void s.deletePoint(p.id) },
      ],
      { x: e.containerPoint.x, y: e.containerPoint.y },
    );
  };
  // Handlers read the latest callbacks without forcing markers to be rebuilt.
  const cb = useRef({ openMenu, openPoint: ui.openPoint });
  cb.current = { openMenu, openPoint: ui.openPoint };

  useEffect(() => {
    if (!map) return;
    const pane = map.getPane(PANE) ?? map.createPane(PANE);
    pane.style.zIndex = "590"; // units are in markerPane (600)
    pane.classList.toggle("no-clicks", !interactive);
  }, [map, interactive]);

  useEffect(() => {
    if (!map || !visible) return;
    const group = L.layerGroup().addTo(map);
    for (const p of s.points) {
      const selected = p.id === ui.selectedPointId;
      L.marker([p.y, p.x], { icon: makeIcon(p, selected), pane: PANE, riseOnHover: true, zIndexOffset: selected ? 1000 : 0 })
        .on("click", () => cb.current.openPoint(p.id))
        .on("contextmenu", (e) => cb.current.openMenu(p, e))
        .addTo(group);
    }
    return () => void group.remove();
  }, [map, visible, s.points, ui.selectedPointId]);

  return null;
}
