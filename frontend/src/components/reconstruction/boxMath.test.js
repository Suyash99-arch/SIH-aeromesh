import test from "node:test";
import assert from "node:assert/strict";
import {
  deduplicateOverlappingBoxes,
  fitBoxDimensionsAndHeading,
  getClassBoxColor,
  selectVisibleBoxes,
} from "./boxMath.js";

test("fitBoxDimensionsAndHeading derives yaw from trajectory_3d", () => {
  const { dimensions, yaw } = fitBoxDimensionsAndHeading({
    class: "van",
    trajectory_3d: [
      [0, 0, 0],
      [3, 0, 3],
    ],
  });
  assert.equal(dimensions.length, 3);
  assert.ok(Math.abs(yaw - Math.atan2(3, 3)) < 1e-6);
});

test("deduplicateOverlappingBoxes removes overlapping lower-confidence duplicates", () => {
  const objs = [
    { object_id: "OBJ_1", position_3d: [10, 0, 10], confidence: 0.9 },
    { object_id: "OBJ_2", position_3d: [10.4, 0, 10.2], confidence: 0.5 },
    { object_id: "OBJ_3", position_3d: [25, 0, 10], confidence: 0.7 },
  ];
  const deduped = deduplicateOverlappingBoxes(objs, 1.6);
  assert.deepEqual(deduped.map((o) => o.object_id), ["OBJ_1", "OBJ_3"]);
});

test("selectVisibleBoxes caps count, filters confidence, and preserves selectedId", () => {
  const objs = Array.from({ length: 30 }, (_, i) => ({
    object_id: `OBJ_${i}`,
    position_3d: [i * 5, 0, 0],
    confidence: i === 29 ? 0.2 : 0.85,
  }));
  const visible = selectVisibleBoxes(objs, { maxVisible: 10, selectedId: "OBJ_29", minConfidence: 0.5 });
  assert.equal(visible.length, 10);
  assert.ok(visible.some((o) => o.object_id === "OBJ_29"));
  assert.equal(getClassBoxColor("car", { isSelected: true }), "#fbbf24");
});
