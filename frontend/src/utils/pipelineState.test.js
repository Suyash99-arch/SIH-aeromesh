import test from "node:test";
import assert from "node:assert/strict";
import { deriveMissionPipelineState } from "./pipelineState.js";

test("light mode uploaded mission maps to UPLOADED_AWAITING_COMPUTE with stages 2-8 skipped_light_mode", () => {
  const mission = {
    id: "m-light-1",
    status: "NOT_RUN",
    video: { uploaded: true, size_bytes: 1024 * 1024 },
    processing: { heavy_reconstruction_available: false },
  };
  const res = deriveMissionPipelineState(mission, { pipeline_mode: "light", reconstruction_engine: "disabled" });
  assert.equal(res.state, "UPLOADED_AWAITING_COMPUTE");
  assert.equal(res.isLightAwaitingCompute, true);
  assert.equal(res.isRunning, false);
  assert.equal(res.percent, 0);
  assert.equal(res.stages[0].status, "done");
  for (let i = 1; i < 8; i += 1) {
    assert.equal(res.stages[i].status, "skipped_light_mode");
    assert.equal(res.stages[i].statusLabel, "Needs local compute");
  }
});

test("running mission exposes RUNNING state, current stage, percent, and startedAt", () => {
  const mission = {
    id: "m-run-1",
    pipeline: {
      state: "RUNNING",
      current_stage: "detection",
      percent: 42,
      started_at: "2026-12-01T07:00:00Z",
      stages: [
        { id: "video", label: "01 Video", status: "done" },
        { id: "quality", label: "02 Quality", status: "done" },
        { id: "detection", label: "03 AI detection", status: "running" },
        { id: "trajectory", label: "04 Trajectory", status: "pending" },
        { id: "reconstruction", label: "05 3D model", status: "pending" },
        { id: "measurements", label: "06 Measurements", status: "pending" },
        { id: "intelligence", label: "07 Intelligence", status: "pending" },
        { id: "report", label: "08 Report", status: "pending" },
      ],
    },
  };
  const res = deriveMissionPipelineState(mission, { pipeline_mode: "full" });
  assert.equal(res.state, "RUNNING");
  assert.equal(res.isRunning, true);
  assert.equal(res.currentStage, "detection");
  assert.equal(res.percent, 42);
  assert.equal(res.startedAt, "2026-12-01T07:00:00Z");
  assert.equal(res.stages[2].status, "running");
});

test("failed mission exposes FAILED state, failing stage, errorSummary, and requestId", () => {
  const mission = {
    id: "m-fail-1",
    pipeline: {
      state: "FAILED",
      failed_stage: "video",
      error_summary: "Corrupt video file: moov atom not found",
      request_id: "req-xyz-123",
      percent: 0,
      stages: [
        { id: "video", label: "01 Video", status: "failed" },
        { id: "quality", label: "02 Quality", status: "pending" },
        { id: "detection", label: "03 AI detection", status: "pending" },
        { id: "trajectory", label: "04 Trajectory", status: "pending" },
        { id: "reconstruction", label: "05 3D model", status: "pending" },
        { id: "measurements", label: "06 Measurements", status: "pending" },
        { id: "intelligence", label: "07 Intelligence", status: "pending" },
        { id: "report", label: "08 Report", status: "pending" },
      ],
    },
  };
  const res = deriveMissionPipelineState(mission);
  assert.equal(res.state, "FAILED");
  assert.equal(res.isFailed, true);
  assert.equal(res.failedStage, "video");
  assert.equal(res.errorSummary, "Corrupt video file: moov atom not found");
  assert.equal(res.requestId, "req-xyz-123");
  assert.equal(res.stages[0].status, "failed");
});

test("completed mission exposes COMPLETED state and 100%", () => {
  const mission = {
    id: "m-done-1",
    status: "COMPLETE",
    video: { uploaded: true, size_bytes: 1000 },
  };
  const res = deriveMissionPipelineState(mission, { pipeline_mode: "light" });
  assert.equal(res.state, "COMPLETED");
  assert.equal(res.isCompleted, true);
  assert.equal(res.percent, 100);
  assert.equal(res.completedCount, 8);
});

test("awaiting compute exposes workerOnline=false and offline prompt message", () => {
  const mission = {
    id: "m-wait-1",
    pipeline: {
      state: "UPLOADED_AWAITING_COMPUTE",
      worker_online: false,
      worker_status_message: "Waiting for the local worker (is your laptop on?)",
      stages: [
        { id: "video", label: "01 Video", status: "done" },
        { id: "quality", label: "02 Quality", status: "skipped_light_mode" },
        { id: "detection", label: "03 AI detection", status: "skipped_light_mode" },
        { id: "trajectory", label: "04 Trajectory", status: "skipped_light_mode" },
        { id: "reconstruction", label: "05 3D model", status: "skipped_light_mode" },
        { id: "measurements", label: "06 Measurements", status: "skipped_light_mode" },
        { id: "intelligence", label: "07 Intelligence", status: "skipped_light_mode" },
        { id: "report", label: "08 Report", status: "skipped_light_mode" },
      ],
    },
  };
  const res = deriveMissionPipelineState(mission, { pipeline_mode: "light" });
  assert.equal(res.workerOnline, false);
  assert.equal(res.workerStatusMessage, "Waiting for the local worker (is your laptop on?)");
});

test("running worker job exposes worker hostname and device", () => {
  const mission = {
    id: "m-run-w",
    pipeline: {
      state: "RUNNING",
      current_stage: "reconstruction",
      percent: 62,
      worker: { worker_id: "lap-1", hostname: "Suyash-Laptop", device: "YOLO/Depth=cuda, SfM=cpu" },
      stages: [
        { id: "video", label: "01 Video", status: "done" },
        { id: "quality", label: "02 Quality", status: "done" },
        { id: "detection", label: "03 AI detection", status: "done" },
        { id: "trajectory", label: "04 Trajectory", status: "done" },
        { id: "reconstruction", label: "05 3D model", status: "running" },
        { id: "measurements", label: "06 Measurements", status: "pending" },
        { id: "intelligence", label: "07 Intelligence", status: "pending" },
        { id: "report", label: "08 Report", status: "pending" },
      ],
    },
  };
  const res = deriveMissionPipelineState(mission, { pipeline_mode: "light" });
  assert.equal(res.worker.hostname, "Suyash-Laptop");
  assert.equal(res.percent, 62);
});
