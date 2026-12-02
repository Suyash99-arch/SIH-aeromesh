export const CANONICAL_STAGES = [
  { id: "video", label: "01 Video", fullName: "1. Video Validation & Extraction" },
  { id: "quality", label: "02 Quality", fullName: "2. Quality & Blur Filtering" },
  { id: "detection", label: "03 AI detection", fullName: "3. Tiled AI Object Detection" },
  { id: "trajectory", label: "04 Trajectory", fullName: "4. Multi-View Feature Matching" },
  { id: "reconstruction", label: "05 3D model", fullName: "5. 3D COLMAP Photogrammetry" },
  { id: "measurements", label: "06 Measurements", fullName: "6. Photogrammetric Scale & GIS" },
  { id: "intelligence", label: "07 Intelligence", fullName: "7. Spatial Multi-View Triangulation" },
  { id: "report", label: "08 Report", fullName: "8. Certified PDF & GeoJSON Deliverables" },
];

export function getStageUiMeta(status) {
  switch (status) {
    case "done":
      return { icon: "✓", statusLabel: "Done", tone: "completed" };
    case "running":
      return { icon: "⟳", statusLabel: "Running", tone: "in_progress" };
    case "failed":
      return { icon: "✗", statusLabel: "Failed", tone: "failed" };
    case "skipped_light_mode":
      return { icon: "⏸", statusLabel: "Needs local compute", tone: "skipped_light_mode" };
    default:
      return { icon: "○", statusLabel: "Pending", tone: "not_run" };
  }
}

export function deriveMissionPipelineState(mission, healthConfig = null) {
  const safeMission = mission || {};
  const lightweightMode =
    healthConfig?.pipeline_mode === "light" ||
    healthConfig?.reconstruction_engine === "disabled" ||
    safeMission?.processing?.heavy_reconstruction_available === false;

  const apiPipeline = safeMission.pipeline;
  if (apiPipeline && Array.isArray(apiPipeline.stages) && apiPipeline.stages.length === 8) {
    let state = String(apiPipeline.state || "UPLOADED_AWAITING_COMPUTE").toUpperCase();
    const stages = apiPipeline.stages.map((st, idx) => {
      const meta = CANONICAL_STAGES[idx] || { id: st.id, label: st.label, fullName: st.label };
      let status = st.status || "pending";
      if (lightweightMode && state === "UPLOADED_AWAITING_COMPUTE" && idx > 0 && status === "pending") {
        status = "skipped_light_mode";
      }
      return {
        id: st.id || meta.id,
        label: st.label || meta.label,
        fullName: meta.fullName,
        status,
        startedAt: st.started_at || null,
        completedAt: st.completed_at || null,
        durationSeconds: st.duration_seconds ?? null,
        ...getStageUiMeta(status),
      };
    });

    const completedCount = stages.filter((s) => s.status === "done").length;
    return {
      state,
      currentStage: apiPipeline.current_stage || null,
      percent: state === "RUNNING" ? Number(apiPipeline.percent || 0) : state === "COMPLETED" ? 100 : 0,
      startedAt: apiPipeline.started_at || null,
      completedAt: apiPipeline.completed_at || null,
      failedStage: state === "FAILED" ? apiPipeline.failed_stage || null : null,
      errorSummary: state === "FAILED" ? apiPipeline.error_summary || null : null,
      requestId: apiPipeline.request_id || null,
      worker: apiPipeline.worker || safeMission.worker || null,
      workerOnline: apiPipeline.worker_online ?? null,
      workerStatusMessage: apiPipeline.worker_status_message || null,
      stages,
      completedCount,
      totalCount: stages.length,
      isRunning: state === "RUNNING",
      isQueued: state === "QUEUED",
      isLightAwaitingCompute: state === "UPLOADED_AWAITING_COMPUTE",
      isFailed: state === "FAILED",
      isCompleted: state === "COMPLETED",
      isCancelled: state === "CANCELLED",
    };
  }

  // Fallback derivation when mission.pipeline is not present (e.g. legacy/seeded/offline objects)
  const rawStatus = String(safeMission.status || "").toLowerCase();
  const proc = safeMission.processing || {};
  const procStatus = String(proc.status || "").toLowerCase();
  const uploaded =
    safeMission.video?.uploaded === true ||
    Number(safeMission.video?.size_bytes || 0) > 0 ||
    Number(safeMission.video?.total_frames || 0) > 0 ||
    Boolean(safeMission.video_path);

  const hasFailure =
    ["failed", "reconstruction_failed", "interrupted"].includes(rawStatus) ||
    procStatus === "failed";
  const isCancelled = ["cancelled", "canceled"].includes(rawStatus);
  const isQueued = rawStatus === "queued" || procStatus === "queued";
  const isRunning = ["processing", "running"].includes(rawStatus) || procStatus === "processing";
  const isCompleted =
    ["complete", "completed", "reconstruction_ready", "processing_complete"].includes(rawStatus) && !hasFailure;

  let state = "UPLOADED_AWAITING_COMPUTE";
  if (isCancelled) state = "CANCELLED";
  else if (hasFailure) state = "FAILED";
  else if (isQueued) state = "QUEUED";
  else if (isRunning) state = "RUNNING";
  else if (isCompleted) state = "COMPLETED";
  else if (lightweightMode || uploaded || rawStatus === "not_run" || rawStatus === "video_uploaded") {
    state = "UPLOADED_AWAITING_COMPUTE";
  }

  const breakdown = safeMission.stage_breakdown || {};
  const breakdownKeys = ["ingest", "quality", "detection", "tracking", "reconstruction", "measurements", "spatial_fusion", "report"];
  const failedStage = hasFailure ? (safeMission.failed_stage || proc.failed_stage || "pipeline") : null;
  const currentStage = isRunning ? (safeMission.current_stage || proc.step || "video") : null;

  const stages = CANONICAL_STAGES.map((meta, idx) => {
    const bVal = String(breakdown[breakdownKeys[idx]] || "").toLowerCase();
    let status = "pending";
    if (["completed", "complete", "succeeded", "success"].includes(bVal) || (idx === 0 && uploaded) || isCompleted) {
      status = "done";
    } else if (state === "FAILED" && failedStage && (failedStage.toLowerCase().includes(meta.id) || bVal === "failed")) {
      status = "failed";
    } else if (state === "RUNNING" && currentStage && (currentStage.toLowerCase().includes(meta.id) || bVal === "in_progress")) {
      status = "running";
    } else if (state === "UPLOADED_AWAITING_COMPUTE" && idx > 0) {
      status = "skipped_light_mode";
    }
    return {
      ...meta,
      status,
      startedAt: null,
      completedAt: null,
      durationSeconds: null,
      ...getStageUiMeta(status),
    };
  });

  const completedCount = stages.filter((s) => s.status === "done").length;
  return {
    state,
    currentStage,
    percent: state === "RUNNING" ? Number(safeMission.progress || proc.progress || Math.round((completedCount / 8) * 100)) : state === "COMPLETED" ? 100 : 0,
    startedAt: proc.started_at || null,
    completedAt: proc.completed_at || null,
    failedStage,
    errorSummary: hasFailure ? (safeMission.error || safeMission.error_message || safeMission.reconstruction?.error || "Pipeline failed") : null,
    requestId: proc.request_id || safeMission.request_id || null,
    stages,
    completedCount,
    totalCount: stages.length,
    isRunning,
    isQueued,
    isLightAwaitingCompute: state === "UPLOADED_AWAITING_COMPUTE",
    isFailed: state === "FAILED",
    isCompleted: state === "COMPLETED",
    isCancelled,
  };
}
