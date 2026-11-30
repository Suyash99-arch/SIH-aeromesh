export const CLASS_COLORS = {
  car: "#38bdf8",
  van: "#38bdf8",
  truck: "#a855f7",
  bus: "#a855f7",
  person: "#22c55e",
  pedestrian: "#22c55e",
  people: "#22c55e",
  human: "#22c55e",
  bicycle: "#f59e0b",
  motorcycle: "#f59e0b",
  motor: "#f59e0b",
  tricycle: "#f59e0b",
  "awning-tricycle": "#f59e0b",
  building: "#94a3b8",
  structure: "#94a3b8",
};

export const CLASS_DEFAULT_DIMENSIONS = {
  bus: [2.4, 2.5, 6.2],
  truck: [2.3, 2.4, 5.6],
  van: [1.9, 1.8, 4.2],
  car: [1.8, 1.4, 3.8],
  motorcycle: [0.8, 1.2, 2.0],
  bicycle: [0.7, 1.1, 1.7],
  person: [0.6, 1.7, 0.6],
  pedestrian: [0.6, 1.7, 0.6],
  people: [0.6, 1.7, 0.6],
  building: [7.5, 7.5, 4.4],
};

export function getClassBoxColor(clsName, { isSelected = false, isLowConf = false, motionState = "" } = {}) {
  if (isSelected) return "#fbbf24";
  if (isLowConf) return "#64748b";
  if (String(motionState).toUpperCase() === "MOVING") return "#f97316";
  const key = String(clsName || "").trim().toLowerCase();
  return CLASS_COLORS[key] || "#22d3ee";
}

export function fitBoxDimensionsAndHeading(obj) {
  const cls = String(obj?.class || obj?.class_name || "car").trim().toLowerCase();
  const defaults = CLASS_DEFAULT_DIMENSIONS[cls] || [1.8, 1.4, 3.6];
  const dims = Array.isArray(obj?.dimensions) && obj.dimensions.length >= 3
    ? obj.dimensions.map((v, idx) => (Number.isFinite(Number(v)) && Number(v) > 0.1 ? Number(v) : defaults[idx]))
    : defaults;

  let yaw = Number.isFinite(Number(obj?.yaw_rad)) ? Number(obj.yaw_rad) : 0;
  if (!yaw && Array.isArray(obj?.trajectory_3d) && obj.trajectory_3d.length >= 2) {
    const first = obj.trajectory_3d[0];
    const last = obj.trajectory_3d[obj.trajectory_3d.length - 1];
    const dx = Number(last?.[0] || 0) - Number(first?.[0] || 0);
    const dz = Number(last?.[2] || 0) - Number(first?.[2] || 0);
    if (Math.hypot(dx, dz) >= 0.8) {
      yaw = Math.atan2(dx, dz);
    }
  }
  return { dimensions: dims, yaw };
}

export function deduplicateOverlappingBoxes(objects, minCenterDist = 1.6, selectedId = null) {
  if (!Array.isArray(objects) || objects.length === 0) return [];
  const sorted = [...objects].sort((a, b) => {
    const aSel = (a.object_id === selectedId || a.track_id === selectedId) ? 1 : 0;
    const bSel = (b.object_id === selectedId || b.track_id === selectedId) ? 1 : 0;
    if (aSel !== bSel) return bSel - aSel;
    const aConf = Number(a.association_confidence ?? a.confidence ?? 0);
    const bConf = Number(b.association_confidence ?? b.confidence ?? 0);
    return bConf - aConf;
  });

  const kept = [];
  for (const obj of sorted) {
    const pos = obj?.position_3d;
    if (!Array.isArray(pos) || pos.length < 3) continue;
    const isSel = obj.object_id === selectedId || obj.track_id === selectedId;
    if (!isSel) {
      const overlaps = kept.some((k) => {
        const kp = k.position_3d;
        const dist = Math.hypot(pos[0] - kp[0], pos[1] - kp[1], pos[2] - kp[2]);
        return dist < minCenterDist;
      });
      if (overlaps) continue;
    }
    kept.push(obj);
  }
  return kept;
}

export function selectVisibleBoxes(objects, { maxVisible = 24, selectedId = null, minConfidence = 0 } = {}) {
  if (!Array.isArray(objects) || objects.length === 0) return [];
  const filtered = objects.filter((obj) => {
    const isSel = obj?.object_id === selectedId || obj?.track_id === selectedId;
    if (isSel) return true;
    const conf = Number(obj?.association_confidence ?? obj?.confidence ?? 1);
    return conf >= minConfidence;
  });
  const deduped = deduplicateOverlappingBoxes(filtered, 1.6, selectedId);
  if (deduped.length <= maxVisible) return deduped;
  const top = deduped.slice(0, maxVisible);
  if (selectedId && !top.some((o) => o.object_id === selectedId || o.track_id === selectedId)) {
    const sel = deduped.find((o) => o.object_id === selectedId || o.track_id === selectedId);
    if (sel) top[top.length - 1] = sel;
  }
  return top;
}
