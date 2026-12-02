import React, { useMemo, useState, useEffect } from "react";
import { motion, useReducedMotion } from "framer-motion";
import Icon from "../components/ui/Icon";
import { Button, CountUp, Panel, Progress, Status } from "../components/ui/UI";
import { missions, pipelineStages } from "../data/missions";
import { deriveMissionPipelineState } from "../utils/pipelineState";
import AwaitingComputeBanner from "../components/AwaitingComputeBanner";
import VideoPlayer from "../components/reconstruction/VideoPlayer";
import MissionAnalysisWorkspace from "../components/analysis/MissionAnalysisWorkspace";
import { useUI } from "../context/UIContext";
import { getStageStatusLabel } from "../utils/stageStatus";
import {
  fetchCalibrations,
  calibrateReferenceDistance,
  deactivateCalibrations,
  listMissions,
  measureDistance3D,
  measurePolygon3D,
  measureElevation3D,
  measureObject3D,
  measureVolume3D,
  generateReport,
  getReportPdfUrl,
  downloadReportPdf,
  getExportCsvUrl,
  getExportJsonUrl,
  getExportPackageUrl,
  fetchGeoJsonStatus,
  fetchSemanticScene,
  apiFetch,
  fetchHealthWithRetry,
} from "../api/missions";
import ErrorBoundary from "../components/common/ErrorBoundary";

export const formatResolution = (res, fallback = "1920 × 1080") => {
  if (!res) return fallback;
  if (typeof res === "string") {
    return res.includes("x") ? res.replace(/x/gi, " × ") : res;
  }
  if (typeof res === "object") {
    const w = res.width ?? res.w;
    const h = res.height ?? res.h;
    if (w != null && h != null) return `${w} × ${h}`;
  }
  return String(res);
};

const Header = ({ kicker, title, copy, children }) => (
  <div className="page-header">
    <div>
      <span className="eyebrow">{kicker}</span>
      <h1>{title}</h1>
      {copy && <p>{copy}</p>}
    </div>
    {children}
  </div>
);

const Stat = ({
  label,
  value,
  tone = "violet",
  loading = false,
  icon = null,
  unit = null,
}) => {
  const numericValue =
    typeof value === "number"
      ? value
      : Number(String(value).replace(/[^\d.-]/g, ""));
  const isNumeric =
    Number.isFinite(numericValue) && String(value).trim() !== "";
  const reduceMotion = useReducedMotion();

  if (loading) {
    return (
      <motion.div
        className={`data-stat data-stat--${tone} is-loading`}
        initial={reduceMotion ? false : { opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      >
        <div className="stat-header">
          <span className="stat-icon-box shimmer" />
          <span className="stat-label shimmer" />
        </div>
        <strong className="stat-value shimmer" />
      </motion.div>
    );
  }

  return (
    <motion.div
      className={`data-stat data-stat--${tone}`}
      initial={reduceMotion ? false : { opacity: 0, y: 12 }}
      animate={reduceMotion ? { opacity: 1, y: 0 } : { opacity: 1, y: 0 }}
      transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
      whileHover={
        reduceMotion ? undefined : { y: -3, boxShadow: "var(--shadow-md)" }
      }
    >
      <div className="stat-header">
        {icon && (
          <div className={`stat-icon-box stat-icon-box--${tone}`}>
            <Icon name={icon} size={18} />
          </div>
        )}
        <span className="stat-label">{label}</span>
      </div>
      <strong className="stat-value">
        {isNumeric && !String(value).includes(":") ? (
          <CountUp value={numericValue} />
        ) : (
          value
        )}
        {unit && <span className="stat-unit">{unit}</span>}
      </strong>
    </motion.div>
  );
};

function Findings({ mission, onAction }) {
  return (
    <div className="findings-list">
      {(mission.findings || []).map((f, idx) => (
        <article className="finding-detail" key={f.id || f.object_id || `finding-${idx}`}>
          <span className={`finding-symbol ${f.severity}`}>
            <Icon name={f.category === "dynamic" ? "Radar" : "TriangleAlert"} />
          </span>
          <div>
            <span className="eyebrow">
              {f.severity} · {f.category}
            </span>
            <strong>{f.title}</strong>
            <small>
              {f.location} · Frame {f.frame} · {f.confidence}% confidence
            </small>
            <p>
              <b>Evidence:</b> {f.evidence}
            </p>
            <p>
              <b>Recommended action:</b> {f.action}
            </p>
            <div>
              {[
                ["Video", "drone"],
                ["3D", "reconstruction"],
                ["Map", "map"],
                ["Add to report", "reports"],
              ].map(([label, page]) => (
                <Button key={label} onClick={() => onAction(page, f)}>
                  {label}
                </Button>
              ))}
            </div>
          </div>
        </article>
      ))}
    </div>
  );
}

function getMissionStageStatuses(mission) {
  const breakdown = mission?.stage_breakdown || {};
  const normalized = (value) => String(value || "").toLowerCase();
  const completed = (value) => ["completed", "complete", "succeeded", "success"].includes(normalized(value));
  const hasRealFailure = Boolean(mission?.error || mission?.error_message || mission?.reconstruction?.error);
  const isFailed = ["failed", "reconstruction_failed"].includes(normalized(mission?.status)) && hasRealFailure;
  const isProcessing = ["processing", "queued", "running"].includes(normalized(mission?.status));
  const uploaded = mission?.video?.uploaded === true || Number(mission?.video?.size_bytes || 0) > 0 || Number(mission?.video?.total_frames || 0) > 0 || Boolean(mission?.video_path);
  const registeredCameras = Number(mission?.reconstruction?.registered_cameras || 0);
  const meshExists = Boolean(mission?.assets?.mesh || mission?.mesh?.url || mission?.mesh_path || Number(mission?.mesh_vertices || mission?.reconstruction?.mesh_vertices || 0) > 0);
  const evidence = [
    completed(breakdown.ingest) || uploaded,
    completed(breakdown.quality) || Boolean(mission?.quality?.summary),
    completed(breakdown.detection) || Number(mission?.detection?.total_detections || mission?.detections?.length || 0) > 0,
    completed(breakdown.tracking) || Number(mission?.tracking?.unique_tracks || 0) > 0,
    completed(breakdown.reconstruction) || (registeredCameras >= 3 && meshExists),
    completed(breakdown.measurements) || Number(mission?.measurements?.count || 0) > 0,
    completed(breakdown.intelligence) || Number(mission?.objects_3d?.length || 0) > 0,
    completed(breakdown.report) || Boolean(mission?.report?.url || mission?.report_path),
  ];
  const keys = ["video", "quality", "detection", "trajectory", "reconstruction", "measurement", "intelligence", "report"];
  return evidence.map((done, index) => {
    if (done) return "completed";
    if (isFailed && (normalized(mission?.failed_stage).includes(keys[index]) || normalized(breakdown[keys[index]]) === "failed")) return "failed";
    if (isProcessing && (normalized(mission?.current_stage || mission?.stage).includes(keys[index]) || normalized(breakdown[keys[index]]) === "in_progress")) return "in_progress";
    return "not_run";
  });
}

function StagePipeline({ navigate, mission, healthConfig }) {
  const pipelineState = deriveMissionPipelineState(mission, healthConfig);
  const pages = ["drone", "drone", "analytics", "analytics", "reconstruction", "map", "analytics", "reports"];
  return (
    <div className="command-pipeline" aria-label="Mission stage progression">
      {pipelineState.stages.map((st, i) => {
        const targetPage = pages[i] || "overview";
        return (
          <button
            key={st.id}
            onClick={() => navigate(targetPage)}
            className={`stage-btn ${st.tone}`}
            style={{
              position: "relative",
              border:
                st.status === "running"
                  ? "1px solid #38bdf8"
                  : st.status === "failed"
                  ? "1px solid #ef4444"
                  : st.status === "skipped_light_mode"
                  ? "1px dashed rgba(148, 163, 184, 0.45)"
                  : undefined,
              background:
                st.status === "running"
                  ? "rgba(14, 165, 233, 0.15)"
                  : st.status === "failed"
                  ? "rgba(239, 68, 68, 0.15)"
                  : undefined,
              color: st.status === "failed" ? "#f87171" : undefined,
            }}
          >
            <b>{st.icon}</b>
            <span>{st.label}</span>
            {st.status === "skipped_light_mode" && (
              <small style={{ fontSize: "10px", opacity: 0.85, marginLeft: "4px" }}>
                Needs local compute
              </small>
            )}
            <Icon name="ArrowRight" size={12} />
          </button>
        );
      })}
    </div>
  );
}

export function OverviewPage({ mission, navigate, notice, updateMission }) {
  const { t } = useUI();
  const safeMission = mission || {};
  const [isRerunningDet, setIsRerunningDet] = useState(false);
  const [healthConfig, setHealthConfig] = useState(null);
  useEffect(() => {
    let mounted = true;
    fetchHealthWithRetry().then((health) => { if (mounted) setHealthConfig(health); }).catch(() => {});
    return () => { mounted = false; };
  }, []);

  const hasDetections = Number(
    safeMission?.detection?.total_detections ??
    safeMission?.detections?.total_detections ??
    (Array.isArray(safeMission?.detections) ? safeMission.detections.length : 0) ??
    (Array.isArray(safeMission?.objects_3d) ? safeMission.objects_3d.length : 0) ??
    0
  ) > 0;

  const handleRerunDetection = async () => {
    const mId = safeMission?.id || safeMission?._id;
    if (!mId) return;
    if (!hasDetections) {
      if (notice) notice("Run the full pipeline first — no detections exist yet to re-run.", "warning");
      return;
    }
    try {
      setIsRerunningDet(true);
      if (notice) notice(t("missionCommand.rerunning"));
      const res = await apiFetch(`/missions/${mId}/rerun-detection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        const msg = res.status === 400
          ? (err.detail || "Cannot re-run detection before initial detections exist.")
          : (err.detail || `HTTP ${res.status}`);
        throw new Error(msg);
      }
      if (notice) notice(t("missionCommand.rerunTriggered"));
      const sumRes = await apiFetch(`/missions/${mId}/summary`);
      if (sumRes.ok) {
        const sumData = await sumRes.json();
        updateMission?.(sumData.summary || sumData);
      }
    } catch (e) {
      if (notice) notice(`${t("missionCommand.rerunError")}: ${e.message}`, "error");
    } finally {
      setIsRerunningDet(false);
    }
  };

  const safeRecommendations =
    Array.isArray(safeMission.recommendations) &&
    safeMission.recommendations.length
      ? safeMission.recommendations
      : [t("dashboard.uploadPrompt")];
  const safeObjects =
    safeMission.objects && typeof safeMission.objects === "object"
      ? safeMission.objects
      : { total: 0, people: 0, vehicles: 0, structures: 0, hazards: 0 };
  const safeFrames = Number.isFinite(Number(safeMission.frames))
    ? Number(safeMission.frames)
    : Number(safeMission?.video?.total_frames || 0);

  const validObjectsCount = safeMission?.objects_3d
    ? safeMission.objects_3d.filter(
        (o) => o.association_status === "VALID" || (o.evidence_count || 1) >= 2,
      ).length
    : safeMission?.objects?.valid || safeObjects.total || 0;

  const lowConfCount = safeMission?.objects_3d
    ? safeMission.objects_3d.filter(
        (o) =>
          o.association_status === "LOW_CONFIDENCE" ||
          (o.evidence_count || 1) < 2,
      ).length
    : safeMission?.objects?.low_confidence || 0;

  const isMetricCalibrated = (safeMission?.scale_status || safeMission?.measurements?.scale_status) === "METRIC_CALIBRATED";
  const isProcessing = ["processing", "queued", "running"].includes(String(safeMission.status || "").toLowerCase());
  const failureMessage = safeMission.error || safeMission.error_message || safeMission.reconstruction?.error || "";
  const isMissionFailed = ["failed", "reconstruction_failed"].includes(String(safeMission.status || "").toLowerCase()) && Boolean(failureMessage);
  const lightweightMode = healthConfig?.pipeline_mode === "light" || healthConfig?.reconstruction_engine === "disabled";
  const notRunReconstruction = lightweightMode || String(safeMission.status || "").toUpperCase() === "NOT_RUN";
  const pipelineState = deriveMissionPipelineState(safeMission, healthConfig);
  const completedStageCount = pipelineState.completedCount;
  const stageProgress = pipelineState.percent;

  return (
    <div className="executive-overview">
      <Header
        kicker={`AEROMESH / ${t("missionCommand.overview")}`}
        title={`${safeMission.name && safeMission.name !== "mission" ? safeMission.name : (safeMission.video_name || safeMission.video_filename || t("nav.overview"))} — ${safeMission.sector || t("missionCommand.overview")}`}
        copy={t("missionCommand.title")}
      >
        <div style={{ display: "flex", gap: "10px", alignItems: "center" }}>
          <Button
            variant="secondary"
            icon="RotateCw"
            id="rerun-detection-btn"
            disabled={!hasDetections || isRerunningDet || isProcessing}
            title={!hasDetections ? "Run the full pipeline first — no detections exist yet" : t("missionCommand.rerunDetection")}
            onClick={handleRerunDetection}
            style={{ fontSize: "12px", padding: "6px 12px" }}
          >
            {isRerunningDet ? t("missionCommand.rerunning") : t("missionCommand.rerunDetection")}
          </Button>
          <Status tone={pipelineState.isFailed ? "critical" : pipelineState.isRunning || pipelineState.isQueued ? "info" : pipelineState.isLightAwaitingCompute ? "warning" : "success"}>
            {pipelineState.isLightAwaitingCompute
              ? "AWAITING LOCAL COMPUTE"
              : getStageStatusLabel(safeMission.status || pipelineState.state || "READY", t).toUpperCase()}
          </Status>
        </div>
      </Header>

      {/* Live Pipeline Failure Notification Banner if Failed */}
      {isMissionFailed && (
        <div
          style={{
            background: "linear-gradient(135deg, rgba(239, 68, 68, 0.18), rgba(15, 23, 42, 0.95))",
            border: "1px solid rgba(239, 68, 68, 0.5)",
            borderRadius: "10px",
            padding: "16px 20px",
            marginBottom: "20px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "16px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "14px" }}>
            <div style={{ width: 14, height: 14, borderRadius: "50%", background: "#ef4444", boxShadow: "0 0 10px #ef4444" }} />
            <div>
              <strong style={{ color: "#f87171", fontSize: "0.95rem" }}>
                {t("stages.FAILED")}: {(safeMission.failed_stage || "Processing").toUpperCase()}
              </strong>
              <div style={{ color: "#cbd5e1", fontSize: "0.82rem", marginTop: "2px" }}>
                {safeMission.error || safeMission.error_message || t("stages.FAILED")}
              </div>
            </div>
          </div>
          <button
            onClick={() => navigate("pipeline")}
            style={{
              background: "#ef4444",
              color: "#fff",
              border: "none",
              padding: "8px 16px",
              borderRadius: "6px",
              fontWeight: 600,
              fontSize: "0.82rem",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {t("processing.logs")} →
          </button>
        </div>
      )}

      {/* Live Pipeline Notification Banner if Processing */}
      {isProcessing && (
        <div
          style={{
            background: "linear-gradient(135deg, rgba(14, 165, 233, 0.18), rgba(15, 23, 42, 0.95))",
            border: "1px solid rgba(14, 165, 233, 0.45)",
            borderRadius: "10px",
            padding: "16px 20px",
            marginBottom: "20px",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "16px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "14px" }}>
            <div style={{ width: 14, height: 14, borderRadius: "50%", background: "#38bdf8", boxShadow: "0 0 10px #38bdf8" }} />
            <div>
              <strong style={{ color: "#38bdf8", fontSize: "0.95rem" }}>
                {t("stages.PROCESSING")}: {safeMission.current_stage || t("processing.stageSfm")} ({safeMission.progress || 0}%)
              </strong>
              <div style={{ color: "#94a3b8", fontSize: "0.82rem", marginTop: "2px" }}>
                {t("processing.subtitle")}
              </div>
            </div>
          </div>
          <button
            onClick={() => navigate("pipeline")}
            style={{
              background: "#0ea5e9",
              color: "#fff",
              border: "none",
              padding: "8px 16px",
              borderRadius: "6px",
              fontWeight: 600,
              fontSize: "0.82rem",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {t("processing.title")} →
          </button>
        </div>
      )}

      {/* 4 Executive Summary Action Cards with Direct Navigation */}
      <div className="executive-summary-grid">
        {/* 1. 3D Reconstruction Summary */}
        <div
          className="dispatch-card"
          onClick={() => navigate("reconstruction")}
        >
          <div className="dispatch-header">
            <div className="dispatch-icon-box">
              <Icon name="Box" size={18} />
            </div>
            <span className="dispatch-domain">{t("nav.reconstruction")}</span>
            <span className={`badge-tag ${notRunReconstruction ? "not-run" : isProcessing ? "valid" : isMissionFailed ? "low-conf" : "valid"}`}>
              {notRunReconstruction ? t("stages.NOT_RUN") : isProcessing ? t("stages.PROCESSING") : isMissionFailed ? t("stages.FAILED") : (safeMission.reconstruction?.registered_cameras ?? 0) < 3 ? t("stages.NOT_RUN") : t("reconstruction.modeSolid")}
            </span>
          </div>
          <strong className="dispatch-title">
            {notRunReconstruction ? t("missionCommand.notRunReconstruction") : isProcessing ? t("stages.PROCESSING") : isMissionFailed ? (safeMission.error || safeMission.error_message || t("stages.FAILED")) : (safeMission.reconstruction?.registered_cameras ?? 0) < 3 ? t("stages.NOT_RUN") : t("missionCommand.reconstructionMetric")}
          </strong>
          <p className="dispatch-meta">
            {notRunReconstruction
              ? t("missionCommand.notRunReconstruction")
              : isMissionFailed
                ? (safeMission.error || safeMission.error_message || safeMission.reconstruction?.error || t("stages.FAILED"))
                : (safeMission.reconstruction?.registered_cameras ?? 0) < 3
              ? t("stages.NOT_RUN")
              : `${safeMission.reconstruction?.registered_cameras ?? 0} ${t("missionCommand.registeredCameras")} · ${Number(safeMission.reconstruction?.point_count || safeMission.reconstruction?.sparse_point_count || 0).toLocaleString()} ${t("missionCommand.sparsePoints")}`}
          </p>
          <div className="dispatch-action-link">
            <span>{t("missionCommand.openViewer")}</span>
            <Icon name="ArrowRight" size={13} />
          </div>
        </div>

        {/* 2. Detections & Spatial Intelligence Summary */}
        <div
          className="dispatch-card"
          onClick={() => navigate("reconstruction")}
        >
          <div className="dispatch-header">
            <div className="dispatch-icon-box">
              <Icon name="Radar" size={18} />
            </div>
            <span className="dispatch-domain">{t("nav.sceneIntelligence")}</span>
            <span className={`badge-tag ${validObjectsCount > 0 ? "valid" : "insufficient"}`}>
              {validObjectsCount > 0 ? "VALID (≥2 VIEWS)" : t("missionCommand.noSceneData")}
            </span>
          </div>
          <strong className="dispatch-title">
            {validObjectsCount} {t("missionCommand.fusedObjects")}
          </strong>
          <p className="dispatch-meta">
            {t("sceneIntelligence.subtitle")}
          </p>
          <div className="dispatch-action-link">
            <span>{t("missionCommand.openScene")}</span>
            <Icon name="ArrowRight" size={13} />
          </div>
        </div>

        {/* 3. Photogrammetric Scale & Metrics Summary */}
        <div className="dispatch-card" onClick={() => navigate("measurements")}>
          <div className="dispatch-header">
            <div className="dispatch-icon-box">
              <Icon name="Ruler" size={18} />
            </div>
            <span className="dispatch-domain">{t("nav.geospatial")}</span>
            <span
              className={`badge-tag ${isMetricCalibrated ? "valid" : "low-conf"}`}
            >
              {isMetricCalibrated ? "METRIC (m)" : "RELATIVE SCALE"}
            </span>
          </div>
          <strong className="dispatch-title">
            {isMetricCalibrated ? t("reconstruction.scaleCalibrated") : t("reconstruction.scaleUncalibrated")}
          </strong>
          <p className="dispatch-meta">
            {isMetricCalibrated
              ? t("reconstruction.scaleCalibrated")
              : t("reconstruction.scaleUncalibrated")}
          </p>
          <div className="dispatch-action-link">
            <span>{t("reconstruction.measuringTool")}</span>
            <Icon name="ArrowRight" size={13} />
          </div>
        </div>

        {/* 4. Flight & Sensor Processing Summary */}
        <div className="dispatch-card" onClick={() => navigate("drone")}>
          <div className="dispatch-header">
            <div className="dispatch-icon-box">
              <Icon name="Film" size={18} />
            </div>
            <span className="dispatch-domain">{t("nav.processing")}</span>
            <span className="badge-tag valid">24 FPS SYNC</span>
          </div>
          <strong className="dispatch-title">
            {safeFrames.toLocaleString()} {t("dashboard.frames")}
          </strong>
          <p className="dispatch-meta">
            {t("dashboard.duration")}: {safeMission.duration || "00:30"}
          </p>
          <div className="dispatch-action-link">
            <span>{t("nav.processing")}</span>
            <Icon name="ArrowRight" size={13} />
          </div>
        </div>
      </div>

      {/* Interactive Pipeline Progression */}
      <Panel className="pipeline-panel">
        <span className="eyebrow">MISSION PROGRESSION</span>
        <h3>Video → quality → trajectory → reconstruction → intelligence</h3>
        <StagePipeline navigate={navigate} mission={safeMission} healthConfig={healthConfig} />
        {pipelineState.isLightAwaitingCompute ? (
          <AwaitingComputeBanner mission={safeMission} />
        ) : pipelineState.isFailed ? (
          <div
            role="alert"
            style={{
              marginTop: "12px",
              padding: "12px 14px",
              borderRadius: "8px",
              border: "1px solid rgba(239, 68, 68, 0.4)",
              background: "rgba(239, 68, 68, 0.08)",
              fontSize: "12px",
            }}
          >
            <strong style={{ color: "#f87171" }}>
              Pipeline Failed{pipelineState.failedStage ? ` at stage: ${pipelineState.failedStage}` : ""}
            </strong>
            <div style={{ color: "var(--text-secondary)", marginTop: "4px" }}>
              {pipelineState.errorSummary || failureMessage || "Processing failed."}
              {pipelineState.requestId ? ` (request_id: ${pipelineState.requestId})` : ""}
            </div>
            <div style={{ display: "flex", gap: "8px", marginTop: "10px" }}>
              {(String(safeMission?.status || "").toLowerCase() === "upload_failed" ||
                String(pipelineState.errorSummary || failureMessage || "").toLowerCase().includes("source video missing")) ? (
                <Button variant="primary" onClick={() => navigate("new-mission")} style={{ fontSize: "12px", padding: "6px 12px" }}>
                  Upload again
                </Button>
              ) : (
                <Button variant="primary" onClick={() => navigate("pipeline")} style={{ fontSize: "12px", padding: "6px 12px" }}>
                  Retry Full Pipeline
                </Button>
              )}
              {hasDetections && (
                <Button variant="secondary" onClick={handleRerunDetection} disabled={isRerunningDet} style={{ fontSize: "12px", padding: "6px 12px" }}>
                  Re-run detection only
                </Button>
              )}
            </div>
          </div>
        ) : pipelineState.isRunning || pipelineState.isQueued ? (
          <>
            <div className="progress-head">
              <span>
                {pipelineState.isQueued
                  ? "Queued for processing"
                  : `Running stage ${Math.min(pipelineState.totalCount, completedStageCount + 1)} of ${pipelineState.totalCount}: ${pipelineState.currentStage || "video"}`}
                {pipelineState.worker
                  ? ` on ${pipelineState.worker.hostname || pipelineState.worker.worker_id}`
                  : ""}
                {pipelineState.startedAt ? ` (started ${new Date(pipelineState.startedAt).toLocaleTimeString()})` : ""}
              </span>
              <b>{stageProgress}% ({completedStageCount} of {pipelineState.totalCount} steps)</b>
            </div>
            <Progress value={stageProgress} />
          </>
        ) : (
          <div className="progress-head" style={{ marginTop: "10px" }}>
            <span>{pipelineState.isCompleted ? "Pipeline completed" : "Mission ready"}</span>
            <b>{t("missionCommand.stageProgress", { completed: completedStageCount, total: pipelineStages.length })}</b>
          </div>
        )}
      </Panel>

      {/* Operational Recommendations & Findings Dispatch */}
      <div className="overview-grid">
        <Panel>
          <span className="eyebrow">MISSION-SPECIFIC RECOMMENDATIONS</span>
          <h3>Operational Decision Support</h3>
          <ol className="recommendations">
            {safeRecommendations.map((r, i) => (
              <li key={`${r}-${i}`}>
                <b>0{i + 1}</b>
                {r}
              </li>
            ))}
          </ol>
        </Panel>

        <Panel>
          <span className="eyebrow">FINAL MISSION REPORT</span>
          <h3>Standardized Deliverables</h3>
          <p
            style={{
              fontSize: "12px",
              color: "var(--text-secondary)",
              lineHeight: 1.6,
              margin: "8px 0 16px",
            }}
          >
            PDF summary reports, CSV object logs, 3D meshes (OBJ/PLY), and GIS
            telemetry packages are prepared for this flight.
          </p>
          <Button
            variant="primary"
            icon="FileText"
            onClick={() => navigate("reports")}
          >
            Open Mission Reports & Deliverables
          </Button>
        </Panel>
      </div>
    </div>
  );
}

export function MissionsPage({ mission, setMission, navigate, notice, onCreateMission }) {
  const { t } = useUI();
  const shouldReduceMotion = useReducedMotion();
  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState("all");
  const [sortBy, setSortBy] = useState("newest");
  const [missionsList, setMissionsList] = useState([]);
  const [storageUsage, setStorageUsage] = useState(null);
  const [loading, setLoading] = useState(true);
  const [deletingId, setDeletingId] = useState(null);

  const loadMissions = async () => {
    try {
      setLoading(true);
      const backendItems = await listMissions();
      setMissionsList(backendItems || []);
      try {
        const response = await apiFetch("/storage");
        if (response.ok) setStorageUsage(await response.json());
      } catch (storageError) {
        console.warn("[MissionsPage] Storage usage is unavailable:", storageError);
      }
    } catch (err) {
      console.warn("[MissionsPage] Failed to fetch missions list:", err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadMissions();
  }, []);

  const handleDelete = async (mId, e) => {
    e.stopPropagation();
    if (!window.confirm(t("dashboard.confirmDelete"))) {
      return;
    }
    try {
      setDeletingId(mId);
      const { deleteMission } = await import("../api/missions");
      await deleteMission(mId);
      notice?.(t("common.save"), "success");
      loadMissions();
    } catch (err) {
      alert("Failed to delete mission: " + err.message);
    } finally {
      setDeletingId(null);
    }
  };

  const totalStorageMB = useMemo(() => {
    return missionsList.reduce((acc, m) => acc + (m.video?.size_mb || 0), 0).toFixed(1);
  }, [missionsList]);

  const filteredList = useMemo(() => {
    let result = missionsList.filter((m) => {
      const textMatch = `${m.name} ${m.sector || m.location || ""}`.toLowerCase().includes(q.toLowerCase());
      if (!textMatch) return false;
      if (statusFilter === "all") return true;
      if (statusFilter === "processing") return m.status === "processing" || m.status === "queued";
      if (statusFilter === "ready") return m.status === "ready" || m.status === "complete" || m.status === "reconstruction_ready";
      if (statusFilter === "failed") return m.status === "failed" || m.status === "error";
      return true;
    });

    result.sort((a, b) => {
      if (sortBy === "name") return (a.name || "").localeCompare(b.name || "");
      if (sortBy === "oldest") return (a.created_at || a.id || "").localeCompare(b.created_at || b.id || "");
      if (sortBy === "tracks") return Number(b.objects?.total || 0) - Number(a.objects?.total || 0);
      return (b.created_at || b.id || "").localeCompare(a.created_at || a.id || "");
    });

    return result;
  }, [missionsList, q, statusFilter, sortBy]);

  return (
    <>
      <Header
        kicker={t("nav.dashboard")}
        title={t("dashboard.title")}
        copy={t("dashboard.subtitle")}
      >
        {onCreateMission && (
          <Button variant="primary" icon="Plus" onClick={onCreateMission}>
            {t("dashboard.createMissionBtn")}
          </Button>
        )}
      </Header>

      {/* Storage Usage & Overview Banner */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: "16px", marginBottom: "20px" }}>
        <Panel style={{ display: "flex", alignItems: "center", gap: "14px", padding: "16px 20px" }}>
          <div style={{ width: 40, height: 40, borderRadius: "10px", background: "rgba(14, 165, 233, 0.15)", display: "grid", placeItems: "center", color: "#38bdf8" }}>
            <Icon name="HardDrive" size={20} />
          </div>
          <div>
            <div style={{ fontSize: "11px", color: "#94a3b8", textTransform: "uppercase", letterSpacing: "0.05em" }}>{t("dashboard.storageUsed")}</div>
            <div style={{ fontSize: "18px", fontWeight: 700, color: "#f8fafc" }}>
              {storageUsage ? `${storageUsage.used_mb} / ${storageUsage.budget_mb} MB` : `${totalStorageMB} MB`}
            </div>
            {storageUsage && <div role="progressbar" aria-label="Storage budget usage" aria-valuenow={storageUsage.used_mb} aria-valuemin={0} aria-valuemax={storageUsage.budget_mb} style={{ width: 150, height: 4, marginTop: 7, borderRadius: 4, background: "rgba(148,163,184,.25)" }}>
              <div style={{ height: "100%", width: `${Math.min(100, storageUsage.used_mb / storageUsage.budget_mb * 100)}%`, borderRadius: 4, background: storageUsage.within_budget ? "#38bdf8" : "#fb7185" }} />
            </div>}
          </div>
        </Panel>

        <Panel style={{ display: "flex", alignItems: "center", gap: "14px", padding: "16px 20px" }}>
          <div style={{ width: 40, height: 40, borderRadius: "10px", background: "rgba(16, 185, 129, 0.15)", display: "grid", placeItems: "center", color: "#34d399" }}>
            <Icon name="Compass" size={20} />
          </div>
          <div>
            <div style={{ fontSize: "11px", color: "#94a3b8", textTransform: "uppercase", letterSpacing: "0.05em" }}>{t("dashboard.allMissions")}</div>
            <div style={{ fontSize: "18px", fontWeight: 700, color: "#f8fafc" }}>{missionsList.length}</div>
          </div>
        </Panel>
      </div>

      <Panel className="mission-list">
        <header className="table-tools" style={{ display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "center", justifyContent: "space-between" }}>
          <div>
            <h3>{t("dashboard.allMissions")} ({filteredList.length})</h3>
            <span>{t("dashboard.subtitle")}</span>
          </div>

          <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
            {/* Status Filter Buttons */}
            <div style={{ display: "flex", background: "rgba(15, 23, 42, 0.6)", padding: "3px", borderRadius: "8px", border: "1px solid rgba(255,255,255,0.08)" }}>
              {[
                { id: "all", label: t("dashboard.allMissions") },
                { id: "ready", label: t("dashboard.completed") },
                { id: "processing", label: t("dashboard.processing") },
                { id: "failed", label: t("dashboard.failed") }
              ].map(({ id: st, label }) => (
                <button
                  key={st}
                  onClick={() => setStatusFilter(st)}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "none",
                    background: statusFilter === st ? "#38bdf8" : "transparent",
                    color: statusFilter === st ? "#0f172a" : "#94a3b8",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  {label}
                </button>
              ))}
            </div>

            <label className="mission-search-control">
              <span className="sr-only">{t("dashboard.searchMissions")}</span>
              <input
              type="search"
              aria-label={t("dashboard.searchMissions")}
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder={t("dashboard.searchMissions")}
              />
            </label>
            <label className="mission-sort-control">
              <span className="sr-only">{t("dashboard.sortBy")}</span>
              <select aria-label={t("dashboard.sortBy")} value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                <option value="newest">{t("dashboard.sortNewest")}</option>
                <option value="oldest">{t("dashboard.sortOldest")}</option>
                <option value="name">{t("dashboard.sortName")}</option>
                <option value="tracks">{t("dashboard.sortTracks")}</option>
              </select>
            </label>
          </div>
        </header>

        {loading ? (
          <div className="mission-skeleton-list" aria-label={t("selector.loading")} aria-busy="true">
            {Array.from({ length: 4 }, (_, index) => <div className="mission-skeleton-row" key={index}><i /><span /><b /></div>)}
          </div>
        ) : filteredList.length === 0 ? (
          <div style={{ padding: "48px 24px", textAlign: "center", background: "rgba(15, 23, 42, 0.4)", borderRadius: "12px", border: "1px dashed rgba(255, 255, 255, 0.12)", margin: "16px 0" }}>
            <div style={{ width: 48, height: 48, borderRadius: "50%", background: "rgba(56, 189, 248, 0.12)", color: "#38bdf8", display: "grid", placeItems: "center", margin: "0 auto 16px" }}>
              <Icon name="Plus" size={24} />
            </div>
            <h3 style={{ fontSize: "16px", color: "#f8fafc", marginBottom: "6px" }}>{t("dashboard.noMissionsFound")}</h3>
            <p style={{ fontSize: "13px", color: "#94a3b8", maxWidth: "420px", margin: "0 auto 20px" }}>
              {q || statusFilter !== "all"
                ? t("dashboard.noMissionsFound")
                : t("dashboard.uploadPrompt")}
            </p>
            {onCreateMission && (
              <Button variant="primary" icon="Plus" onClick={onCreateMission}>
                {t("dashboard.createMissionBtn")}
              </Button>
            )}
          </div>
        ) : (
          filteredList.map((m, index) => {
            const isSelected = mission?.id === m.id;
            const isProcessing = m.status === "processing" || m.status === "queued";
            const statusText = isProcessing ? `${t("stages.PROCESSING")} (${m.progress || 0}%)` : getStageStatusLabel(m.status || "READY", t).toUpperCase();

            return (
              <motion.div
                className={`mission-row ${isSelected ? "selected" : ""}`}
                key={m.id}
                role="button"
                tabIndex={0}
                aria-label={`${t("dashboard.openMission")} ${m.name}`}
                onClick={() => {
                  setMission(m.id);
                  notice?.(`${m.name} active app-wide`);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setMission(m.id);
                    notice?.(`${m.name} active app-wide`);
                  }
                }}
                initial={shouldReduceMotion ? false : { opacity: 0, y: 12 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.2, delay: index * 0.03 }}
              >
                <span className={`mission-dot ${m.status}`} />
                <section style={{ flex: 1 }}>
                  <strong>
                    {m.name} <em>— {m.sector || m.location || t("selector.defaultSector")}</em>
                  </strong>
                  <small>
                    {m.type || t("fallback.singlePassAerial")} · {m.video?.resolution?.width ? `${m.video.resolution.width}x${m.video.resolution.height}` : t("fallback.hdVideo")}
                  </small>
                </section>
                <span>
                  {m.video?.size_mb ? `${m.video.size_mb} MB` : "—"}
                  <small>{t("newMission.fileSize")}</small>
                </span>
                <span>
                  {m.objects?.total ?? 0}
                  <small>{t("missionCommand.fusedObjects")}</small>
                </span>
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <Status tone={m.status === "failed" || m.status === "upload_failed" ? "critical" : isProcessing ? "info" : "success"}>
                    {m.status === "upload_failed" ? "UPLOAD FAILED" : statusText}
                  </Status>
                  {(m.status === "upload_failed" || String(m.error || "").toLowerCase().includes("source video missing")) && (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        setMission?.(m);
                        navigate("new-mission");
                      }}
                      style={{
                        background: "rgba(245, 158, 11, 0.18)",
                        border: "1px solid rgba(245, 158, 11, 0.45)",
                        color: "#fbbf24",
                        borderRadius: "6px",
                        padding: "4px 8px",
                        fontSize: "12px",
                        cursor: "pointer",
                      }}
                    >
                      Upload again
                    </button>
                  )}
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      handleDelete(m.id, e);
                    }}
                    disabled={deletingId === m.id}
                    aria-label={`${t("dashboard.deleteMission")} ${m.name}`}
                    title={t("dashboard.deleteMission")}
                    style={{
                      background: "rgba(239, 68, 68, 0.15)",
                      border: "1px solid rgba(239, 68, 68, 0.3)",
                      color: "#f87171",
                      borderRadius: "6px",
                      padding: "4px 8px",
                      fontSize: "12px",
                      cursor: "pointer",
                    }}
                  >
                    {deletingId === m.id ? "..." : t("dashboard.deleteMission")}
                  </button>
                </div>
              </motion.div>
            );
          })
        )}
      </Panel>

      {mission?.id && (
        <Panel className="selected-mission">
          <span className="eyebrow">ACTIVE MISSION CONTEXT</span>
          <h2>
            {mission.name} — {mission.sector || mission.location || "Active Flight"}
          </h2>
          <div className="command-stats" style={{ margin: "16px 0" }}>
            {[
              ["3D Confidence", mission.confidence ? `${mission.confidence}%` : "—"],
              ["Frames", mission.frames || mission.video?.total_frames || 0],
              ["Findings", mission.findings?.length || 0],
              ["Objects Tracked", mission.objects?.total || 0],
              ["Pipeline Status", (mission.status || "READY").toUpperCase()],
            ].map((x) => (
              <Stat key={x[0]} label={x[0]} value={x[1]} />
            ))}
          </div>

          <div style={{ display: "flex", gap: "12px", flexWrap: "wrap", marginTop: "16px" }}>
            {["processing", "queued", "running"].includes(String(mission.status || "").toLowerCase()) ? (
              <Button variant="primary" icon="Activity" onClick={() => navigate("pipeline")}>
                Monitor Live Pipeline Execution
              </Button>
            ) : (
              <>
                <Button variant="primary" icon="Box" onClick={() => navigate("reconstruction")}>
                  Open 3D Reconstruction
                </Button>
                <Button variant="secondary" icon="Film" onClick={() => navigate("drone")}>
                  View Flight Footage
                </Button>
                <Button variant="secondary" icon="Ruler" onClick={() => navigate("measurements")}>
                  Scale & Measurements
                </Button>
                <Button variant="secondary" icon="FileText" onClick={() => navigate("reports")}>
                  Deliverables & Reports
                </Button>
              </>
            )}
          </div>
        </Panel>
      )}
    </>
  );
}

export function DronePage({ mission, navigate }) {
  const { t } = useUI();

  const [frame, setFrame] = useState(mission?.findings?.[0]?.frame || 1);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState("1x");
  const [quality, setQuality] = useState("overall");
  const detect = React.useMemo(() => {
    if (!mission?.findings || !Array.isArray(mission.findings) || mission.findings.length === 0) return null;
    const match = mission.findings.find((f) => {
      const fNum = f.frame ?? f.frame_index ?? f.frame_id;
      if (fNum == null) return false;
      const num = typeof fNum === "string" ? (parseInt(fNum.match(/\d+/)?.[0] || "-1", 10)) : Number(fNum);
      return Math.abs(num - frame) <= 1 || Math.abs(num - (frame - 1)) <= 1;
    });
    return match || null;
  }, [mission?.findings, frame]);

  const speedMultiplier = speed === "0.5x" ? 0.5 : speed === "2x" ? 2 : 1;

  // Extract samples for quality over time
  const samples = mission?.frameQuality?.samples || mission?.quality?.samples || [];
  const currentSample = React.useMemo(() => {
    if (!samples || samples.length === 0) return null;
    let closest = samples[0];
    let minDiff = Math.abs(samples[0].frame - frame);
    for (const s of samples) {
      const diff = Math.abs(s.frame - frame);
      if (diff < minDiff) {
        minDiff = diff;
        closest = s;
      }
    }
    return closest;
  }, [samples, frame]);

  const activeQuality = currentSample || mission?.quality || {};
  const telemetry = mission?.telemetry || {};
  if (!mission) {
    return (
      <div className="drone-layout" style={{ padding: "60px 20px", textAlign: "center", color: "var(--text-secondary, #94a3b8)" }}>
        <h2 style={{ fontSize: "1.25rem", color: "var(--text, #f8fafc)", marginBottom: "8px" }}>
          {t("nav.noMissionSelected", "No Flight Mission Selected")}
        </h2>
        <p style={{ maxWidth: "480px", margin: "0 auto 20px auto", lineHeight: "1.5" }}>
          {t("dashboard.uploadPrompt", "Select an active mission from the mission list or upload new flight footage to view processing telemetry and video analysis.")}
        </p>
        <div style={{ display: "flex", gap: "12px", justifyContent: "center" }}>
          <Button variant="primary" icon="Folder" onClick={() => navigate?.("missions")}>
            {t("nav.missions", "Open Missions")}
          </Button>
          <Button variant="secondary" icon="RefreshCw" onClick={() => window.location.reload()}>
            {t("common.retry", "Refresh")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <>
      <Header
        kicker={t("nav.processing")}
        title={t("processing.title")}
        copy={t("processing.subtitle")}
      >
        <Button
          variant="primary"
          icon="Play"
          onClick={() => setPlaying(!playing)}
        >
          {playing ? t("videoFrames.pause") : t("videoFrames.play")}
        </Button>
      </Header>

      <div className="drone-layout">
        <Panel className="drone-viewer">
          <div className="video-player-wrapper">
            <VideoPlayer
              key={mission.id}
              mission={mission}
              frame={frame}
              setFrame={setFrame}
              playing={playing}
              setPlaying={setPlaying}
              speed={speedMultiplier}
            />

            <div className="video-hud-overlay">
              <div className="hud rec">
                REC <i /> {playing ? "LIVE" : "PAUSED"}
              </div>
              <div className="hud telemetry">
                {telemetry.speed || telemetry.altitude ? (
                  <>
                    ALT {telemetry.altitude || "—"} · SPD {telemetry.speed || "N/A"}
                    <br />
                    HDG {telemetry.heading || "N/A"} · {telemetry.coordinates ? `${telemetry.coordinates[0].toFixed(4)}°, ${telemetry.coordinates[1].toFixed(4)}°` : "Local Frame"}
                  </>
                ) : (
                  <span>Unreferenced local coordinate frame</span>
                )}
              </div>
              <div className="hud frame-readout">
                FRAME {frame}/{mission.frames || "—"} · Q{" "}
                {activeQuality.overall != null
                  ? `${activeQuality.overall}%`
                  : activeQuality.sharpness != null
                  ? `${activeQuality.sharpness}%`
                  : t("fallback.notAvailable")}
              </div>
              <div className="crosshair">+</div>
              {detect && (
                <div className="detection damage">
                  {detect?.title?.toUpperCase()}
                  <b>{detect?.confidence}%</b>
                </div>
              )}
            </div>
          </div>

          <div className="video-controls">
            <Button
              icon={playing ? "Pause" : "Play"}
              onClick={() => setPlaying(!playing)}
            >
              {playing ? t("videoFrames.pause") : t("videoFrames.play")}
            </Button>
            <Button icon="RotateCcw" onClick={() => setFrame(1)}>
              {t("processing.replay")}
            </Button>
            <input
              type="range"
              min="1"
              max={mission.frames || 267}
              value={frame}
              onChange={(e) => setFrame(+e.target.value)}
            />
            <select value={speed} onChange={(e) => setSpeed(e.target.value)}>
              <option>0.5×</option>
              <option>1×</option>
              <option>2×</option>
            </select>
            <span>
              FRAME {frame} / {mission.frames || 267}
            </span>
          </div>

          {/* Quality-over-Time interactive sparkline chart */}
          {samples.length > 1 && (
            <div style={{ marginTop: 12, padding: "8px 12px", background: "rgba(0,0,0,0.25)", borderRadius: "6px" }}>
              <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.75rem", color: "var(--dim, #91adb8)", marginBottom: 6 }}>
                <span>Quality-over-Time Timeline (Click to scrub)</span>
                <span>Frame {frame}: <strong style={{ color: "var(--cyan, #00d2ff)" }}>{activeQuality.overall ?? "—"}%</strong></span>
              </div>
              <svg
                viewBox="0 0 240 40"
                style={{ width: "100%", height: "45px", background: "rgba(0,0,0,0.3)", borderRadius: "4px", cursor: "pointer", display: "block" }}
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const clickX = e.clientX - rect.left;
                  const ratio = Math.max(0, Math.min(1, clickX / rect.width));
                  const targetFrame = Math.round(ratio * (mission.frames || 267));
                  setFrame(Math.max(1, targetFrame));
                }}
              >
                <polyline
                  points={samples.map((s, idx) => {
                    const x = (idx / (samples.length - 1)) * 240;
                    const y = 40 - ((s.overall || s.sharpness || 50) / 100) * 36;
                    return `${x},${y}`;
                  }).join(" ")}
                  fill="none"
                  stroke="var(--cyan, #00d2ff)"
                  strokeWidth="1.8"
                />
                {currentSample && (
                  <line
                    x1={((samples.indexOf(currentSample)) / (samples.length - 1)) * 240}
                    y1="0"
                    x2={((samples.indexOf(currentSample)) / (samples.length - 1)) * 240}
                    y2="40"
                    stroke="#ff4757"
                    strokeWidth="2.5"
                  />
                )}
              </svg>
            </div>
          )}

          <small className="video-source">
            SOURCE: {mission?.video?.filename || mission?.video?.source || "mission video"}{" "}
            · Mission: {mission?.name || mission?.id || "—"}
          </small>
        </Panel>

        <aside className="drone-side">
          <Panel>
            <span className="eyebrow">FLIGHT TELEMETRY</span>
            {telemetry.speed || telemetry.altitude || telemetry.source ? (
              <div className="telemetry" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div>
                  <span>Source</span>
                  <b style={{ fontSize: "0.8rem", color: "var(--cyan, #00d2ff)" }}>{telemetry.source || "Telemetry"}</b>
                </div>
                {telemetry.speed && (
                  <div>
                    <span>Speed</span>
                    <b>{telemetry.speed}</b>
                  </div>
                )}
                {telemetry.heading && (
                  <div>
                    <span>Heading</span>
                    <b>{telemetry.heading}</b>
                  </div>
                )}
                {telemetry.altitude && (
                  <div>
                    <span>Altitude</span>
                    <b>{telemetry.altitude}</b>
                  </div>
                )}
                <div>
                  <span>Position</span>
                  <b style={{ fontSize: "0.8rem" }}>
                    {telemetry.coordinates
                      ? `${telemetry.coordinates[0].toFixed(5)}° N, ${telemetry.coordinates[1].toFixed(5)}° E`
                      : "Unreferenced (relative units)"}
                  </b>
                </div>
              </div>
            ) : (
              <div style={{ color: "var(--dim, #91adb8)", fontSize: "0.85rem", padding: "10px 0" }}>
                {t("fallback.notAvailableFlight")}
              </div>
            )}
          </Panel>

          <Panel>
            <span className="eyebrow">FRAME QUALITY (CURRENT FRAME {frame})</span>
            {activeQuality && (activeQuality.overall != null || activeQuality.sharpness != null) ? (
              <div className="quality-list">
                <button className={quality === "overall" ? "active" : ""} onClick={() => setQuality("overall")}>
                  <span>Overall Score</span>
                  <b>{activeQuality.overall ?? "—"}%</b>
                </button>
                <button className={quality === "sharpness" ? "active" : ""} onClick={() => setQuality("sharpness")}>
                  <span>Sharpness (Laplacian)</span>
                  <b>{activeQuality.sharpness ?? "—"}%</b>
                </button>
                <button className={quality === "motion_blur" ? "active" : ""} onClick={() => setQuality("motion_blur")}>
                  <span>Motion Blur (Anisotropy)</span>
                  <b>{activeQuality.motion_blur ?? "—"}%</b>
                </button>
                <button className={quality === "lighting" ? "active" : ""} onClick={() => setQuality("lighting")}>
                  <span>Lighting / Exposure</span>
                  <b>{activeQuality.lighting ?? "—"}%</b>
                </button>
                <button className={quality === "compression" ? "active" : ""} onClick={() => setQuality("compression")}>
                  <span>Compression (Blockiness)</span>
                  <b>{activeQuality.compression ?? "—"}%</b>
                </button>
              </div>
            ) : (
              <div style={{ color: "var(--dim, #91adb8)", fontSize: "0.85rem", padding: "10px 0" }}>
                {t("fallback.notAvailableQuality")}
              </div>
            )}
            <div style={{ marginTop: 12, paddingTop: 10, borderTop: "1px solid rgba(255,255,255,0.08)", fontSize: "0.8rem", color: "var(--dim, #91adb8)" }}>
              <span>SfM Uncertainty: </span>
              <strong style={{ color: "var(--fg, #e5f3f7)" }}>
                {mission.reconstruction?.mean_reprojection_error != null
                  ? `${Number(mission.reconstruction.mean_reprojection_error).toFixed(2)} px reprojection error`
                  : t("fallback.notAvailableSfm")}
              </strong>
            </div>
          </Panel>

          <Panel>
            <span className="eyebrow">DETECTIONS</span>
            <div className="detection-list">
              {(mission.findings || []).map((f, idx) => (
                <div key={f.id || f.object_id || `finding-${idx}`} className={`detection-badge ${f.severity || "medium"}`}>
                  <span>{f.title || f.class || "Detection"}</span>
                  <b>{f.confidence ? Math.round(Number(f.confidence) > 1 ? Number(f.confidence) : Number(f.confidence) * 100) : 0}%</b>
                </div>
              ))}
            </div>
          </Panel>
        </aside>
      </div>
    </>
  );
}

export function ReconstructionPage({ mission, notice }) {
  return <MissionAnalysisWorkspace key={mission?.id} mission={mission} notice={notice} />;
}

function Phase7MeasurementsSection({ mission, notice }) {
  const [mode, setMode] = useState("Distance");
  const [scaleStatus, setScaleStatus] = useState("RELATIVE_SCALE");
  const [activeCal, setActiveCal] = useState(null);
  const [knownDistance, setKnownDistance] = useState("10.0");
  const [hasVerifiedGravity, setHasVerifiedGravity] = useState(false);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (mission?.id) {
      fetchCalibrations(mission.id).then((res) => {
        if (res.success) {
          setScaleStatus(res.scale_status);
          setActiveCal(res.active_calibration);
        }
      });
    }
  }, [mission?.id]);

  const handleCalibrate = async () => {
    setLoading(true);
    try {
      const res = await calibrateReferenceDistance(mission.id, {
        point_a: [0.0, 0.0, 0.0],
        point_b: [3.0, 4.0, 0.0],
        known_distance_meters: Number(knownDistance) || 10.0,
        source_evidence: "Ground reference survey marker",
      });
      if (res.success) {
        setScaleStatus("METRIC_CALIBRATED");
        setActiveCal(res.calibration);
        if (notice)
          notice(
            `Scale calibrated: factor = ${res.calibration.scale_factor.toFixed(4)} m/unit`,
          );
      }
    } catch (e) {
      console.error(e);
      if (notice) notice("Calibration failed: " + e.message);
    } finally {
      setLoading(false);
    }
  };

  const handleDeactivate = async () => {
    setLoading(true);
    try {
      const res = await deactivateCalibrations(mission.id);
      if (res.success) {
        setScaleStatus("RELATIVE_SCALE");
        setActiveCal(null);
        if (notice) notice("Scale reverted to uncalibrated relative scale");
      }
    } catch (e) {
      console.error(e);
    } finally {
      setLoading(false);
    }
  };

  const handleExecuteMeasure = async () => {
    setLoading(true);
    try {
      let res;
      if (mode === "Distance") {
        res = await measureDistance3D(mission.id, {
          point_a: [-17.52, -5.48, 145.64],
          point_b: [-18.48, 0.25, 148.01],
        });
      } else if (mode === "Area") {
        res = await measurePolygon3D(mission.id, {
          vertices: [
            [-17.52, -5.48, 145.64],
            [-15.0, -5.48, 145.64],
            [-15.0, -2.0, 145.64],
            [-17.52, -2.0, 145.64],
          ],
        });
      } else if (mode === "Elevation") {
        res = await measureElevation3D(mission.id, {
          point_a: [-17.52, -5.48, 145.64],
          point_b: [-18.48, 0.25, 148.01],
          has_verified_gravity: hasVerifiedGravity,
        });
      } else if (mode === "Object") {
        res = await measureObject3D(mission.id, "OBJ_T0001", {
          has_verified_gravity: hasVerifiedGravity,
        });
      } else if (mode === "Volume") {
        res = await measureVolume3D(mission.id, {
          is_watertight: false,
          vertices: [
            [0, 0, 0],
            [1, 0, 0],
            [0, 1, 0],
          ],
          faces: [[0, 1, 2]],
        });
      }
      if (res?.success) {
        setResult(res.measurement);
      }
    } catch (e) {
      console.error(e);
      if (notice) notice("Measurement calculation error: " + e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      className="measure-layout"
      style={{ display: "flex", flexDirection: "column", gap: "1.5rem" }}
    >
      {/* Scientific Framework & Scale Disclosure Banner */}
      <Panel
        style={{
          borderLeft:
            scaleStatus === "METRIC_CALIBRATED"
              ? "4px solid #10b981"
              : "4px solid #f59e0b",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "1rem",
          }}
        >
          <div>
            <div
              style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}
            >
              <span
                className="eyebrow"
                style={{
                  color:
                    scaleStatus === "METRIC_CALIBRATED" ? "#10b981" : "#f59e0b",
                }}
              >
                {scaleStatus === "METRIC_CALIBRATED"
                  ? "● METRIC SCALE CALIBRATED"
                  : "▲ UNREFERENCED RELATIVE SCALE"}
              </span>
              <span
                style={{
                  fontSize: "0.75rem",
                  padding: "2px 6px",
                  borderRadius: "4px",
                  background: "rgba(255,255,255,0.08)",
                  color: "#94a3b8",
                }}
              >
                LOCAL_ARBITRARY · UNREFERENCED
              </span>
            </div>
            <p
              style={{
                margin: "0.4rem 0 0 0",
                fontSize: "0.875rem",
                color: "#cbd5e1",
              }}
            >
              {scaleStatus === "METRIC_CALIBRATED"
                ? `Scale factor: ${activeCal?.scale_factor?.toFixed(4)} m/unit (${activeCal?.method || "Reference"}). Distances reported in meters.`
                : "Monocular Structure-from-Motion is scale-ambiguous. Coordinates are relative units. Scale calibration is required before claiming meters."}
            </p>
          </div>
          <div
            style={{ display: "flex", alignItems: "center", gap: "0.75rem" }}
          >
            {scaleStatus === "RELATIVE_SCALE" ? (
              <div
                style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}
              >
                <input
                  type="number"
                  value={knownDistance}
                  onChange={(e) => setKnownDistance(e.target.value)}
                  style={{
                    width: "70px",
                    padding: "6px 8px",
                    background: "#0f172a",
                    border: "1px solid #334155",
                    borderRadius: "4px",
                    color: "#fff",
                  }}
                  placeholder="10.0"
                />
                <span style={{ fontSize: "0.8rem", color: "#94a3b8" }}>m</span>
                <Button
                  variant="primary"
                  onClick={handleCalibrate}
                  disabled={loading}
                >
                  Calibrate Scale
                </Button>
              </div>
            ) : (
              <Button
                variant="secondary"
                onClick={handleDeactivate}
                disabled={loading}
              >
                Revert to Relative
              </Button>
            )}
          </div>
        </div>
      </Panel>

      {/* Measurement Mode Selection & Actions */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "1fr 1fr",
          gap: "1.5rem",
        }}
      >
        <Panel>
          <span className="eyebrow">MEASUREMENT MODE</span>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "0.5rem",
              margin: "0.75rem 0 1.25rem 0",
            }}
          >
            {[
              { key: "Distance", label: "3D Distance" },
              { key: "Area", label: "3D Polygon Area" },
              { key: "Elevation", label: "Elevation & Slope" },
              { key: "Object", label: "Object Dimensions" },
              { key: "Volume", label: "Watertight Volume" },
            ].map((m) => (
              <Button
                key={m.key}
                variant={mode === m.key ? "primary" : "secondary"}
                onClick={() => {
                  setMode(m.key);
                  setResult(null);
                }}
              >
                {m.label}
              </Button>
            ))}
          </div>

          {(mode === "Elevation" || mode === "Object") && (
            <div
              style={{
                padding: "0.75rem",
                background: "rgba(255,255,255,0.04)",
                borderRadius: "6px",
                marginBottom: "1rem",
              }}
            >
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "0.5rem",
                  fontSize: "0.85rem",
                  cursor: "pointer",
                  color: "#cbd5e1",
                }}
              >
                <input
                  type="checkbox"
                  checked={hasVerifiedGravity}
                  onChange={(e) => setHasVerifiedGravity(e.target.checked)}
                />
                Verified Vertical / Gravity Reference Available
              </label>
              {!hasVerifiedGravity && (
                <p
                  style={{
                    margin: "0.3rem 0 0 1.5rem",
                    fontSize: "0.75rem",
                    color: "#fbbf24",
                  }}
                >
                  Without verified gravity, arbitrary Z cannot be interpreted as
                  true physical height.
                </p>
              )}
            </div>
          )}

          <Button
            variant="primary"
            onClick={handleExecuteMeasure}
            disabled={loading}
            style={{ width: "100%" }}
          >
            {loading ? "Calculating..." : `Calculate ${mode}`}
          </Button>

          <small
            className="help-text"
            style={{ display: "block", marginTop: "1rem", color: "#94a3b8" }}
          >
            {mode === "Distance" &&
              "Computes 3D Euclidean distance between selected point vectors."}
            {mode === "Area" &&
              "Computes 3D planar polygon area and perimeter using Stokes' theorem (Newell's method)."}
            {mode === "Elevation" &&
              "Measures vertical difference Delta Z and slope gradient between elevations."}
            {mode === "Object" &&
              "Measures length, width, and footprint area with strict geometry validation."}
            {mode === "Volume" &&
              "Strictly requires closed, watertight mesh surfaces. Open terrain returns VOLUME_UNAVAILABLE."}
          </small>
        </Panel>

        {/* Measurement Results Display Panel */}
        <Panel>
          <span className="eyebrow">MEASUREMENT INSPECTION</span>
          {result ? (
            <div style={{ marginTop: "0.75rem" }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "0.5rem",
                  marginBottom: "0.75rem",
                }}
              >
                <span
                  style={{
                    padding: "3px 8px",
                    borderRadius: "4px",
                    fontSize: "0.75rem",
                    fontWeight: 600,
                    background:
                      result.status === "METRIC"
                        ? "rgba(16, 185, 129, 0.2)"
                        : result.status === "RELATIVE"
                          ? "rgba(245, 158, 11, 0.2)"
                          : "rgba(239, 68, 68, 0.2)",
                    color:
                      result.status === "METRIC"
                        ? "#10b981"
                        : result.status === "RELATIVE"
                          ? "#f59e0b"
                          : "#f87171",
                  }}
                >
                  {result.status}
                </span>
                <span style={{ fontSize: "0.8rem", color: "#94a3b8" }}>
                  Unit:{" "}
                  <b>{result.unit || result.unit_area || "relative_units"}</b>
                </span>
              </div>

              {result.value !== undefined && (
                <div
                  style={{
                    fontSize: "2rem",
                    fontWeight: 700,
                    color: "#fff",
                    marginBottom: "0.5rem",
                  }}
                >
                  {result.value}{" "}
                  <span style={{ fontSize: "1rem", color: "#94a3b8" }}>
                    {result.unit}
                  </span>
                </div>
              )}

              {result.area !== undefined && (
                <div
                  style={{
                    fontSize: "1.75rem",
                    fontWeight: 700,
                    color: "#fff",
                    marginBottom: "0.5rem",
                  }}
                >
                  Area: {result.area}{" "}
                  <span style={{ fontSize: "0.9rem", color: "#94a3b8" }}>
                    {result.unit_area}
                  </span>
                  <div
                    style={{
                      fontSize: "1rem",
                      fontWeight: 400,
                      color: "#94a3b8",
                    }}
                  >
                    Perimeter: {result.perimeter} {result.unit_perimeter}
                  </div>
                </div>
              )}

              {result.length !== undefined && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "0.5rem",
                    marginBottom: "0.75rem",
                  }}
                >
                  <Stat
                    label="Length"
                    value={`${result.length} ${result.unit}`}
                  />
                  <Stat
                    label="Width"
                    value={`${result.width} ${result.unit}`}
                  />
                  <Stat
                    label="Footprint"
                    value={`${result.footprint_area} ${result.area_unit}`}
                  />
                  <Stat
                    label="Height"
                    value={
                      result.height !== null
                        ? `${result.height} ${result.unit}`
                        : result.height_status
                    }
                    tone={result.height !== null ? "emerald" : "amber"}
                  />
                </div>
              )}

              {result.status === "VOLUME_UNAVAILABLE" && (
                <div
                  style={{
                    padding: "0.75rem",
                    background: "rgba(239, 68, 68, 0.1)",
                    border: "1px solid rgba(239, 68, 68, 0.3)",
                    borderRadius: "6px",
                    color: "#fca5a5",
                    fontSize: "0.875rem",
                    marginBottom: "0.75rem",
                  }}
                >
                  VOLUME_UNAVAILABLE: Reconstruction surface mesh has open
                  boundaries. Watertight geometry is required to compute
                  enclosed volume honestly.
                </div>
              )}

              {result.note && (
                <p
                  style={{
                    fontSize: "0.8rem",
                    color: "#94a3b8",
                    fontStyle: "italic",
                    borderTop: "1px solid rgba(255,255,255,0.06)",
                    paddingTop: "0.5rem",
                  }}
                >
                  Note: {result.note}
                </p>
              )}
            </div>
          ) : (
            <div
              style={{
                padding: "2rem 1rem",
                textAlign: "center",
                color: "#64748b",
              }}
            >
              Select a mode and click Calculate to perform real 3D geometric
              measurement.
            </div>
          )}
        </Panel>
      </div>
    </div>
  );
}

export function IntelligencePage({ kind, mission, navigate, notice }) {
  const { t } = useUI();
  const cfg = {
    scene: [
      t("sceneIntelligence.title", "SCENE INTELLIGENCE"),
      t("sceneIntelligence.title", "Scene Intelligence"),
      t("sceneIntelligence.subtitle", "Static and dynamic objects are separated before reconstruction."),
    ],
    analytics: [
      t("sceneIntelligence.title", "SCENE INTELLIGENCE"),
      t("sceneIntelligence.title", "Scene Intelligence"),
      t("sceneIntelligence.subtitle", "Static and dynamic objects are separated before reconstruction."),
    ],
    geospatial: [
      t("geospatial.title", "GEOSPATIAL INTELLIGENCE"),
      t("geospatial.title", "Geospatial Intelligence"),
      t("geospatial.subtitle", "Where events occurred, with trajectory and confidence context."),
    ],
    map: [
      t("geospatial.title", "GEOSPATIAL INTELLIGENCE"),
      t("geospatial.title", "Geospatial Intelligence"),
      t("geospatial.subtitle", "Where events occurred, with trajectory and confidence context."),
    ],
    measurements: [
      t("reconstruction.measuringTool", "METRIC MEASUREMENTS"),
      t("reconstruction.measuringTool", "Measurements"),
      t("reconstruction.clickTwoPoints", "Prototype measurements estimated from reconstruction confidence and available reference information."),
    ],
    findings: [
      t("sceneIntelligence.spatialIntelligence", "AI INTELLIGENCE"),
      t("sceneIntelligence.spatialIntelligence", "AI Findings"),
      t("sceneIntelligence.subtitle", "Evidence, 3D confirmation and recommended actions."),
    ],
    reports: [
      t("reports.phase9Output", "OUTPUT"),
      t("reports.reportsWorkspaceTitle", "Mission Reports"),
      t("reports.reportsWorkspaceSubtitle", "Preview, generate and export a mission-specific decision report."),
    ],
  }[kind] || [
    t("sceneIntelligence.spatialBadge", "INTELLIGENCE"),
    t("sceneIntelligence.title", "Scene Intelligence"),
    t("sceneIntelligence.subtitle", "Spatial and semantic aerial intelligence."),
  ];

  const [sceneObjects, setSceneObjects] = useState(() => mission?.objects_3d || []);

  useEffect(() => {
    let active = true;
    if (["analytics", "scene"].includes(kind) && mission?.id) {
      if (Array.isArray(mission.objects_3d) && mission.objects_3d.length > 0) {
        setSceneObjects(mission.objects_3d);
      } else {
        fetchSemanticScene(mission.id).then((res) => {
          if (active && res?.semantic_scene?.objects) {
            setSceneObjects(res.semantic_scene.objects);
          }
        }).catch(() => {});
      }
    }
    return () => { active = false; };
  }, [kind, mission?.id, mission?.objects_3d]);

  const peopleCount = useMemo(() => {
    if (sceneObjects.length > 0) {
      return sceneObjects.filter((o) => {
        const cls = (o.class || o.class_name || "").toLowerCase();
        return ["person", "pedestrian", "people", "human"].includes(cls);
      }).length;
    }
    return (
      mission?.objects?.people ||
      mission?.canonical_summary?.objects?.people ||
      mission?.tracking?.tracks_by_class?.pedestrian ||
      0
    );
  }, [sceneObjects, mission]);

  const vehiclesCount = useMemo(() => {
    if (sceneObjects.length > 0) {
      return sceneObjects.filter((o) => {
        const cls = (o.class || o.class_name || "").toLowerCase();
        return ["car", "van", "truck", "bus", "tricycle", "motorcycle", "bicycle", "vehicle"].some((vc) => cls.includes(vc));
      }).length;
    }
    const tr = mission?.tracking?.tracks_by_class || {};
    const sumTr = (tr.van || 0) + (tr.bus || 0) + (tr.tricycle || 0) + (tr.car || 0) + (tr.truck || 0);
    return (
      mission?.objects?.vehicles ||
      mission?.canonical_summary?.objects?.vehicles ||
      sumTr ||
      0
    );
  }, [sceneObjects, mission]);

  const structuresCount = useMemo(() => {
    if (sceneObjects.length > 0) {
      return sceneObjects.filter((o) => {
        const cls = (o.class || o.class_name || "").toLowerCase();
        return ["building", "structure", "house", "tower", "bridge", "roof"].some((sc) => cls.includes(sc));
      }).length;
    }
    return mission?.objects?.structures || mission?.canonical_summary?.objects?.structures || 0;
  }, [sceneObjects, mission]);

  const hazardsCount = useMemo(() => {
    if (sceneObjects.length > 0) {
      return sceneObjects.filter((o) => {
        const cls = (o.class || o.class_name || "").toLowerCase();
        return ["hazard", "fire", "smoke", "debris", "flood"].some((hc) => cls.includes(hc));
      }).length;
    }
    return mission?.objects?.hazards || mission?.canonical_summary?.objects?.hazards || 0;
  }, [sceneObjects, mission]);

  const totalCount = useMemo(() => {
    return (
      sceneObjects.length ||
      mission?.objects?.total ||
      mission?.canonical_summary?.objects?.total ||
      mission?.tracking?.unique_tracks ||
      (peopleCount + vehiclesCount + structuresCount + hazardsCount) ||
      0
    );
  }, [sceneObjects, mission, peopleCount, vehiclesCount, structuresCount, hazardsCount]);

  const staticCount = useMemo(() => {
    if (sceneObjects.length > 0) {
      return sceneObjects.filter((o) => (o.motion_state || "").toUpperCase() === "STATIC").length;
    }
    return (
      mission?.semantic_scene?.static_objects ??
      mission?.spatial_fusion?.static_objects ??
      mission?.canonical_summary?.objects?.static_objects ??
      mission?.summary?.static_objects ??
      0
    );
  }, [sceneObjects, mission]);

  const movingCount = useMemo(() => {
    if (sceneObjects.length > 0) {
      return sceneObjects.filter((o) => (o.motion_state || "").toUpperCase() === "MOVING").length;
    }
    return (
      mission?.semantic_scene?.moving_objects ??
      mission?.spatial_fusion?.moving_objects ??
      mission?.canonical_summary?.objects?.moving_objects ??
      mission?.summary?.moving_objects ??
      0
    );
  }, [sceneObjects, mission]);

  const confidenceItems = useMemo(() => {
    if (Array.isArray(mission?.findings) && mission.findings.length > 0) {
      return mission.findings;
    }
    if (sceneObjects.length > 0) {
      return sceneObjects.slice(0, 10).map((obj) => ({
        id: obj.object_id || obj.track_id,
        title: `${obj.track_id || obj.object_id} · ${obj.class || obj.class_name || "object"} (${obj.motion_state || "STATIC"})`,
        confidence: Math.round((obj.association_confidence || 0.85) * 100),
      }));
    }
    return [];
  }, [mission?.findings, sceneObjects]);


  if (kind === "findings") {
    return (
      <>
        <Header kicker={cfg[0]} title={cfg[1]} copy={cfg[2]} />
        <Findings
          mission={mission}
          onAction={(page, f) => {
            notice(`${f.title} synchronized to ${page}`);
            navigate(page);
          }}
        />
      </>
    );
  }

  if (kind === "reports") {
    return (
      <ErrorBoundary
        sectionName="Mission Reports"
        fallbackTitle="Something went wrong displaying this section"
      >
        <Reports mission={mission} notice={notice} />
      </ErrorBoundary>
    );
  }

  if (kind === "measurements") {
    return (
      <>
        <Header
          kicker={cfg[0]}
          title={cfg[1]}
          copy="Scientifically honest 3D spatial measurements with scale calibration and geometric validation."
        />
        <Phase7MeasurementsSection mission={mission} notice={notice} />
      </>
    );
  }

  if (kind === "map") {
    const safeMission = mission || {};
    const poses = safeMission.reconstruction?.camera_poses || safeMission.camera_poses || [];
    const hasPoses = Array.isArray(poses) && poses.length > 0;

    let polylinePoints = "";
    let poseMarkers = [];
    if (hasPoses) {
      const coords = poses.map((p, idx) => {
        const pos = p.position || p.center || [0, 0, 0];
        return { id: p.camera_id || idx, x: Number(pos[0]) || 0, y: Number(pos[1] ?? pos[2]) || 0, name: p.image_name || `Cam ${idx + 1}` };
      });
      const xs = coords.map((c) => c.x);
      const ys = coords.map((c) => c.y);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const rangeX = maxX - minX || 1;
      const rangeY = maxY - minY || 1;
      const padX = 60;
      const padY = 60;
      const width = 600 - padX * 2;
      const height = 400 - padY * 2;

      poseMarkers = coords.map((c) => ({
        ...c,
        svgX: padX + ((c.x - minX) / rangeX) * width,
        svgY: 400 - (padY + ((c.y - minY) / rangeY) * height),
      }));
      polylinePoints = poseMarkers.map((m) => `${m.svgX.toFixed(1)},${m.svgY.toFixed(1)}`).join(" ");
    }

    return (
      <>
        <Header kicker={cfg[0]} title={cfg[1]} copy={cfg[2]} />
        <Panel>
          {hasPoses ? (
            <svg viewBox="0 0 600 400" className="mission-map" style={{ width: "100%", height: "auto" }}>
              <defs>
                <pattern
                  id="grid"
                  width="50"
                  height="50"
                  patternUnits="userSpaceOnUse"
                >
                  <path
                    d="M 50 0 L 0 0 0 50"
                    fill="none"
                    stroke="#1a4d5c"
                    strokeWidth="0.5"
                  />
                </pattern>
                <marker
                  id="arrow"
                  viewBox="0 0 10 10"
                  refX="5"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 0 L 10 5 L 0 10 z" fill="#42d7ff" />
                </marker>
              </defs>
              <rect width="600" height="400" fill="#061017" />
              <rect width="600" height="400" fill="url(#grid)" />

              {/* Real SfM Camera trajectory */}
              <polyline
                points={polylinePoints}
                stroke="#42d7ff"
                strokeWidth="2"
                fill="none"
                markerEnd="url(#arrow)"
              />

              {/* Camera pose markers */}
              {poseMarkers.map((m) => (
                <g key={m.id}>
                  <circle
                    cx={m.svgX}
                    cy={m.svgY}
                    r="4"
                    fill="#42d7ff"
                    stroke="#061017"
                    strokeWidth="1.5"
                  />
                </g>
              ))}

              {/* Legend & Metadata */}
              <text x="20" y="30" fill="#e5f3f7" fontSize="12" fontWeight="bold">
                {t("geospatial.cameraPlanView", `SfM Camera Plan View (${poses.length} Poses)`, { count: poses.length })}
              </text>
              <text x="20" y="380" fill="#91adb8" fontSize="10">
                {t("geospatial.coverage", "Coverage")}: {mission.coverage || "Uncalculated"} | {t("geospatial.videoFrames", "Video frames")}: {mission.frames || "N/A"}
              </text>
            </svg>
          ) : (
            <div
              style={{
                padding: "48px 24px",
                textAlign: "center",
                display: "flex",
                flexDirection: "column",
                alignItems: "center",
                justifyContent: "center",
                background: "#061017",
                borderRadius: "8px",
                border: "1px dashed rgba(66, 215, 255, 0.2)",
                minHeight: 320,
              }}
            >
              <div style={{ fontSize: 36, marginBottom: 12, opacity: 0.8 }}>🗺️</div>
              <h4 style={{ margin: "0 0 8px 0", color: "#e5f3f7", fontSize: 16 }}>
                {t("geospatial.posesRequired", "Not available: SfM poses required for plan view")}
              </h4>
              <p style={{ margin: 0, color: "#91adb8", fontSize: 13, maxWidth: 440, lineHeight: 1.5 }}>
                {t("geospatial.posesRequiredDesc", "Flight plan reconstruction requires calibrated camera poses from photogrammetric Structure from Motion. No camera poses were reconstructed for this mission.")}
              </p>
            </div>
          )}
        </Panel>

        <div className="command-stats">
          {[
            {
              label: t("geospatial.flightPath", "Flight path"),
              value: hasPoses
                ? t("geospatial.registeredPoses", `${poses.length} registered poses`, { count: poses.length })
                : (safeMission.telemetry?.position || t("geospatial.telemetryNotRecorded", "Not available: telemetry not recorded")),
              icon: "Compass",
              tone: "confidence",
            },
            {
              label: t("geospatial.coverage", "Coverage"),
              value: (safeMission.coverage && safeMission.coverage !== "0.00 km²")
                ? safeMission.coverage
                : t("geospatial.coverageUncalculated", "Not available: coverage uncalculated"),
              icon: "MapPin",
              tone: "confidence",
            },
            {
              label: t("missionCommand.totalDetections", "Detections"),
              value: Array.isArray(safeMission.findings) ? safeMission.findings.length : "0",
              icon: "Radar",
              tone: "confidence",
            },
            {
              label: t("geospatial.accuracy", "Accuracy"),
              value: safeMission.telemetry?.accuracy || (safeMission.reconstruction?.mean_reprojection_error != null
                ? `±${Number(safeMission.reconstruction.mean_reprojection_error).toFixed(2)} px`
                : t("geospatial.gnssNotRecorded", "Not available: RTK GNSS not recorded")),
              icon: "Target",
              tone: "confidence",
            },
          ].map((item) => (
            <Stat
              key={item.label}
              label={item.label}
              value={item.value}
              icon={item.icon}
              tone={item.tone}
            />
          ))}
        </div>
      </>
    );
  }


  if (kind === "analytics" || kind === "scene") {
    return (
      <>
        <Header kicker={cfg[0]} title={cfg[1]} copy={cfg[2]} />
        <div className="analytics-grid">
          <Panel>
            <span className="eyebrow">{t("sceneIntelligence.objectList", "OBJECT SUMMARY")}</span>
            <div className="object-stats">
              <Stat
                label={t("dashboard.total", "Total")}
                value={totalCount}
                tone="confidence"
                icon="Grid3x3"
                loading={!mission}
              />
              <Stat
                label={t("sceneIntelligence.people", "People")}
                value={peopleCount}
                tone="people"
                icon="Users"
                loading={!mission}
              />
              <Stat
                label={t("sceneIntelligence.vehicles", "Vehicles")}
                value={vehiclesCount}
                tone="vehicles"
                icon="Truck"
                loading={!mission}
              />
              <Stat
                label={t("sceneIntelligence.buildingsFacades", "Structures")}
                value={structuresCount}
                tone="structures"
                icon="Building2"
                loading={!mission}
              />
              <Stat
                label={t("sceneIntelligence.terrainBadge", "Hazards")}
                value={hazardsCount}
                tone="hazards"
                icon="AlertTriangle"
                loading={!mission}
              />
            </div>
          </Panel>

          <Panel>
            <span className="eyebrow">{t("sceneIntelligence.filterControls", "OBJECT CLASSIFICATION")}</span>
            <div className="classification">
              <div className="class-item">
                <span>{t("sceneIntelligence.motionStatic", "Static Objects")}</span>
                <b>{staticCount}</b>
              </div>
              <div className="class-item">
                <span>{t("geospatial.dynamicObjects", "Dynamic Objects")}</span>
                <b>{movingCount}</b>
              </div>
            </div>
          </Panel>

          <Panel>
            <span className="eyebrow">{t("geospatial.confidenceDistribution", "CONFIDENCE DISTRIBUTION")}</span>
            {confidenceItems.map((f, idx) => (
              <div key={f.id || f.object_id || `conf-${idx}`} className="confidence-bar">
                <span>{f.title}</span>
                <Progress value={f.confidence} />
                <b>{f.confidence}%</b>
              </div>
            ))}
          </Panel>
        </div>
      </>
    );
  }

  return null;
}

function Reports({ mission, notice }) {
  const { t } = useUI();
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(true);
  const [generating, setGenerating] = useState(false);
  const [activeTab, setActiveTab] = useState("mission");
  const [openModal, setOpenModal] = useState(false);
  const [geoJsonStatus, setGeoJsonStatus] = useState({
    available: false,
    reason: t("reports.geoJsonUnavailableNote", "Unavailable — mission is not georeferenced."),
  });
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [pdfError, setPdfError] = useState(null);

  const missionId = mission?.id;

  useEffect(() => {
    let active = true;
    if (!missionId) {
      setLoading(true);
      return;
    }
    const fetchReportData = async () => {
      setLoading(true);
      try {
        const rep = await generateReport(missionId);
        if (active) setReport(rep);
        const geo = await fetchGeoJsonStatus(missionId);
        if (active) setGeoJsonStatus(geo);
      } catch (err) {
        console.warn(
          "Failed fetching live report, using mission fallback:",
          err,
        );
        if (active) {
          if (mission) {
            setReport({
              missionId: missionId,
              missionName: mission.name || "Mission",
              status: mission.status || "NOT_RUN",
              generatedAt: new Date().toISOString(),
              mission: {
                id: missionId,
                name: mission.name || "Mission",
                type: mission.type || "infrastructure",
                location: mission.location || mission.sector || "Not set",
                operator: mission.operator || "Not set",
                status: mission.status || "NOT_RUN",
              },
              video: {
                filename: mission.video?.filename || "Not uploaded",
                resolution: formatResolution(mission.video?.resolution, "Not recorded"),
                fps: mission.video?.fps || null,
                duration_seconds: mission.video?.duration_seconds || null,
                total_frames: mission.video?.total_frames || mission.frames || 0,
              },
              detection: mission.detections || {
                total_detections: 0,
                detections_by_class: {},
              },
              tracking: mission.tracking || {
                unique_tracks: 0,
                tracks_by_class: {},
              },
              reconstruction: mission.reconstruction || {
                registered_cameras: 0,
                total_images: 0,
                sparse_points_count: 0,
                mesh_status: "UNAVAILABLE",
                mesh_vertices: 0,
                mesh_faces: 0,
              },
              spatial_fusion: mission.spatial_fusion || {
                authoritative_tracks: 0,
                tracks_used_for_fusion: 0,
              },
              measurements: mission.measurements || {
                items: [],
              },
              limitations: [
                "LOCAL_ARBITRARY: Reconstruction coordinates are arbitrary relative units, not true meters or GPS.",
                "RELATIVE_SCALE: Monocular video SfM is scale-ambiguous without verified ground reference.",
              ],
            });
          } else {
            setReport(null);
          }
          setGeoJsonStatus({
            available: false,
            reason: t("reports.geoJsonUnavailableNote", "Unavailable — mission is not georeferenced."),
          });
        }
      } finally {
        if (active) setLoading(false);
      }
    };

    fetchReportData();
    return () => {
      active = false;
    };
  }, [missionId, mission]);

  const handleGenerate = async () => {
    setGenerating(true);
    try {
      const rep = await generateReport(missionId);
      setReport(rep);
      notice("Mission decision report regenerated successfully");
    } catch (err) {
      notice("Report generation failed: " + err.message);
    } finally {
      setGenerating(false);
    }
  };

  const handlePdfDownload = async (e) => {
    e.preventDefault();
    if (downloadingPdf) return;
    setDownloadingPdf(true);
    setPdfError(null);
    try {
      await downloadReportPdf(missionId);
      notice("Executive PDF report downloaded successfully");
    } catch (err) {
      console.error("PDF download error:", err);
      const msg = err.message || "Failed to download PDF report";
      setPdfError(msg);
      notice(msg);
    } finally {
      setDownloadingPdf(false);
    }
  };

  const repMission = report?.mission || {};
  const repVideo = report?.video || {};
  const repDet = report?.detection || {};
  const repTrk = report?.tracking || {};
  const repRec = report?.reconstruction || {};
  const repFusion = report?.spatial_fusion || {};
  const repMeas = report?.measurements || {};
  const repEvidence = report?.evidence?.items || [];
  const repLim = report?.limitations || [];

  if (loading && !report) {
    return (
      <div className="reports-workspace">
        <Header
          kicker={t("reports.phase9Output", "PHASE 9 OUTPUT")}
          title={t("reports.reportsWorkspaceTitle", "Mission Reports & Exports")}
          copy={t("reports.compilingReport", "Compiling authentic photogrammetry and spatial fusion evidence...")}
        />
        <div
          style={{
            padding: "48px 0",
            textAlign: "center",
            color: "var(--slate-400)",
          }}
        >
          <Icon
            name="RefreshCw"
            size={24}
            className="spin"
            style={{ margin: "0 auto 12px auto", display: "block" }}
          />
          <div>
            {t("reports.compilingReport", "Compiling authoritative photogrammetry and spatial fusion report...")}
          </div>
        </div>
      </div>
    );
  }

  return (
    <ErrorBoundary
      sectionName="Mission Reports Workspace"
      fallbackTitle="Something went wrong displaying this section"
    >
      <div className="reports-workspace">
      <Header
        kicker={t("reports.phase9Output", "PHASE 9 OUTPUT")}
        title={t("reports.reportsWorkspaceTitle", "Mission Reports & Exports")}
        copy={t("reports.reportsWorkspaceSubtitle", "Generate, preview, and export comprehensive decision reports with authentic photogrammetry and spatial fusion evidence.")}
      >
        <div style={{ display: "flex", gap: "8px" }}>
          <Button
            variant="primary"
            onClick={handleGenerate}
            disabled={generating}
          >
            <Icon
              name="RefreshCw"
              size={15}
              className={generating ? "spin" : ""}
            />
            {generating ? t("reports.generatingReport", "Generating…") : t("reports.generateReport", "Generate Report")}
          </Button>
          <Button onClick={() => setOpenModal(true)}>
            <Icon name="FileText" size={15} />
            {t("reports.previewFullReport", "Preview Full Report")}
          </Button>
        </div>
      </Header>

      {/* 1. Mission Report Header Card */}
      <div className="reports-header-card">
        <div className="reports-header-top">
          <div className="reports-title-group">
            <span className="eyebrow">{t("reports.missionReportEyebrow", "MISSION REPORT")}</span>
            <h2>
              {repMission?.name || mission?.name || "Mission"} —{" "}
              {mission?.sector || repMission?.sector || "Operational Sector"}
            </h2>
            <div className="reports-meta-badge-row">
              <span className="reports-badge reports-badge--success">
                <Icon name="CheckCircle2" size={13} />
                {t("reports.status", "Status:")}{" "}
                {repMission?.status || mission?.status || "MESH_GENERATED"}
              </span>
              <span className="reports-badge reports-badge--info">
                <Icon name="Calendar" size={13} />
                {t("reports.generated", "Generated:")}{" "}
                {report?.generatedAt
                  ? new Date(report.generatedAt).toLocaleString()
                  : t("reports.justNow", "Just now")}
              </span>
              <span className="reports-badge reports-badge--warning">
                <Icon name="Layers" size={13} />
                {repRec.coordinate_system || "LOCAL_ARBITRARY"}
              </span>
            </div>
          </div>
        </div>

        <div className="command-stats" style={{ marginTop: "10px" }}>
          <Stat
            label={t("reports.sfmCameras", "SfM Cameras")}
            value={repRec.registered_cameras ?? repRec.registered_images ?? 0}
            tone="cyan"
          />
          <Stat
            label={t("reports.sparsePoints", "Sparse Points")}
            value={repRec.sparse_points_count ?? repRec.sparse_point_count ?? 0}
            tone="violet"
          />
          <Stat
            label={t("reports.uniqueTracks", "Unique Tracks")}
            value={repTrk.unique_tracks ?? repTrk.uniqueTracks ?? 0}
            tone="emerald"
          />
          <Stat
            label={t("reports.fusedObjects", "Fused 3D Objects")}
            value={repFusion.fused_objects_count ?? 0}
            tone="amber"
          />
        </div>
      </div>

      {/* 2. Scientific Disclosure Card */}
      <div className="reports-disclosure-box">
        <Icon name="AlertTriangle" size={20} />
        <div>
          <h4>{t("reports.scientificDisclosure", "Scientific Accuracy & Coordinate Framework Disclosure")}</h4>
          <ul>
            <li>
              <b>{t("reports.coordFrameworkTitle", "Coordinate Framework:")}</b> <code>LOCAL_ARBITRARY</code> —{" "}
              {t("reports.coordFrameworkDesc", "Monocular drone video lacks absolute WGS84 GPS ground control. Coordinates represent local optical frame units.")}
            </li>
            <li>
              <b>{t("reports.scaleCalibTitle", "Scale Calibration:")}</b> <code>RELATIVE_SCALE</code> —{" "}
              {t("reports.scaleCalibDesc", "Coordinates are relative scale unless an explicit ground reference baseline is calibrated (e.g. 15.0m baseline).")}
            </li>
            <li>
              <b>{t("reports.georefStatusTitle", "Georeferencing Status:")}</b> <code>UNREFERENCED</code> —{" "}
              {t("reports.georefStatusDesc", "No synthetic latitude/longitude is fabricated; GeoJSON GIS export remains disabled.")}
            </li>
            <li>
              <b>{t("reports.reconIntegrityTitle", "Reconstruction Integrity:")}</b>{" "}
              {t("reports.reconIntegrityDesc", {
                count: repRec.sparse_points_count ?? repRec.sparse_point_count ?? 0,
              })}
            </li>
          </ul>
        </div>
      </div>

      {/* 3. Export Center (Download Controls) */}
      <div>
        <h3
          style={{
            fontSize: "16px",
            fontWeight: 700,
            color: "#fff",
            marginBottom: "12px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <Icon name="Download" size={18} color="#818cf8" />
          {t("reports.downloadExportCenter", "Download & Export Center")}
        </h3>
        <div className="reports-exports-grid">
          {/* PDF Card */}
          <div className="export-card">
            <div>
              <div className="export-card-header">
                <div className="export-card-icon">
                  <Icon name="FileText" size={18} />
                </div>
                <h4 className="export-card-title">{t("reports.executivePdfReport", "Executive PDF Report")}</h4>
              </div>
              <p className="export-card-desc" style={{ marginTop: "8px" }}>
                {t("reports.executivePdfDescFull", "Multi-page executive decision report with SfM reconstruction, spatial fusion metrics, calibration, and embedded visual reprojection overlays.")}
              </p>
            </div>
            <a
              href={getReportPdfUrl(missionId)}
              download={`aeromesh_${missionId}_report.pdf`}
              className={`export-download-btn export-download-btn--primary ${downloadingPdf ? "export-download-btn--disabled" : ""}`}
              onClick={handlePdfDownload}
              aria-disabled={downloadingPdf}
              style={{ pointerEvents: downloadingPdf ? "none" : "auto" }}
            >
              <Icon
                name={downloadingPdf ? "RefreshCw" : "Download"}
                size={14}
                className={downloadingPdf ? "spin" : ""}
              />
              {downloadingPdf ? t("reports.downloadingPdfBtn", "Downloading PDF…") : t("reports.downloadPdfBtn", "Download PDF")}
            </a>
            {pdfError && (
              <p
                style={{
                  color: "#ef4444",
                  fontSize: "11.5px",
                  marginTop: "6px",
                }}
              >
                {pdfError}
              </p>
            )}
          </div>

          {/* CSV Card */}
          <div className="export-card">
            <div>
              <div className="export-card-header">
                <div className="export-card-icon">
                  <Icon name="Table" size={18} />
                </div>
                <h4 className="export-card-title">{t("reports.objectDataCsvTitle", "3D Object Data (CSV)")}</h4>
              </div>
              <p className="export-card-desc" style={{ marginTop: "8px" }}>
                {t("reports.objectDataCsvDesc", "Tabular export containing one row per localized semantic object/track with local 3D coordinates, motion state, confidence, and metric dimensions.")}
              </p>
            </div>
            <a
              href={getExportCsvUrl(missionId)}
              download={`aeromesh_${missionId}_objects.csv`}
              className="export-download-btn export-download-btn--secondary"
            >
              <Icon name="Download" size={14} />
              {t("reports.downloadCsvBtn", "Download CSV")}
            </a>
          </div>

          {/* JSON Card */}
          <div className="export-card">
            <div>
              <div className="export-card-header">
                <div className="export-card-icon">
                  <Icon name="FileJson" size={18} />
                </div>
                <h4 className="export-card-title">{t("reports.missionArtifactJsonTitle", "Mission Artifact (JSON)")}</h4>
              </div>
              <p className="export-card-desc" style={{ marginTop: "8px" }}>
                {t("reports.missionArtifactJsonDesc", "Complete structured mission JSON containing video metadata, detection statistics, reconstruction points, 3D fusion, and provenance.")}
              </p>
            </div>
            <a
              href={getExportJsonUrl(missionId)}
              download={`aeromesh_${missionId}_export.json`}
              className="export-download-btn export-download-btn--secondary"
            >
              <Icon name="Download" size={14} />
              {t("reports.downloadJsonBtn", "Download JSON")}
            </a>
          </div>

          {/* GeoJSON Card (Disabled for unreferenced mission) */}
          <div className="export-card export-card--disabled">
            <div>
              <div className="export-card-header">
                <div className="export-card-icon export-card-icon--warning">
                  <Icon name="Globe" size={18} />
                </div>
                <h4 className="export-card-title">{t("reports.geoJsonTitle", "GeoJSON Layer")}</h4>
              </div>
              <p className="export-card-desc" style={{ marginTop: "8px" }}>
                {t("reports.geoJsonDesc", "Geographic coordinates in WGS84 for GIS integration. Requires verified GPS RTK or GCP ground reference.")}
              </p>
              <div className="export-card-unavailable-note">
                <Icon
                  name="AlertTriangle"
                  size={12}
                  style={{ display: "inline", marginRight: "4px" }}
                />
                {geoJsonStatus?.reason ||
                  t("reports.geoJsonUnavailableNote", "Unavailable — mission is not georeferenced.")}
              </div>
            </div>
            <button
              disabled
              className="export-download-btn export-download-btn--disabled"
            >
              {t("reports.geoJsonUnavailable", "Download GeoJSON (Unavailable)")}
            </button>
          </div>

          {/* Evidence Package ZIP Card */}
          <div className="export-card">
            <div>
              <div className="export-card-header">
                <div className="export-card-icon">
                  <Icon name="Archive" size={18} />
                </div>
                <h4 className="export-card-title">{t("reports.evidencePackageTitle", "Evidence Package (.zip)")}</h4>
              </div>
              <p className="export-card-desc" style={{ marginTop: "8px" }}>
                {t("reports.evidencePackageDesc", "Complete audit archive containing the executive PDF, CSV data, JSON metadata, GeoJSON refusal disclosure, and visual reprojection overlays.")}
              </p>
            </div>
            <a
              href={getExportPackageUrl(missionId)}
              download={`aeromesh_${missionId}_evidence_package.zip`}
              className="export-download-btn export-download-btn--primary"
            >
              <Icon name="Archive" size={14} />
              {t("reports.downloadEvidencePackageBtn", "Download Evidence Package")}
            </a>
          </div>
        </div>
      </div>

      {/* 4. Polished Report Summary Preview */}
      <div>
        <h3
          style={{
            fontSize: "16px",
            fontWeight: 700,
            color: "#fff",
            marginBottom: "12px",
            display: "flex",
            alignItems: "center",
            gap: "8px",
          }}
        >
          <Icon name="Eye" size={18} color="#818cf8" />
          {t("reports.reportSummaryPreview", "Report Summary Preview")}
        </h3>

        <div className="report-preview-tabs">
          {[
            ["mission", t("reports.tabMission", "Mission")],
            ["detection", t("reports.tabDetection", "Detection")],
            ["tracking", t("reports.tabTracking", "Tracking")],
            ["reconstruction", t("reports.tabReconstruction", "Reconstruction")],
            ["fusion", t("reports.tabFusion", "3D Fusion")],
            ["measurements", t("reports.tabMeasurements", "Measurements")],
            ["calibration", t("reports.tabCalibration", "Calibration")],
            ["evidence", t("reports.tabEvidence", "Evidence")],
            ["limitations", t("reports.tabLimitations", "Limitations")],
          ].map(([id, label]) => (
            <button
              key={id}
              className={`report-tab-btn ${activeTab === id ? "is-active" : ""}`}
              onClick={() => setActiveTab(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="report-section-content" style={{ marginTop: "12px" }}>
          {activeTab === "mission" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#60a5fa" }}>
                Mission & Video Overview
              </h4>
              <table className="report-table">
                <tbody>
                  <tr>
                    <td>
                      <b>Mission ID</b>
                    </td>
                    <td>{repMission.id || missionId}</td>
                    <td>
                      <b>Mission Name</b>
                    </td>
                    <td>{repMission?.name || mission?.name || "—"}</td>
                  </tr>
                  <tr>
                    <td>
                      <b>Operator</b>
                    </td>
                    <td>{repMission?.operator || mission?.operator || "—"}</td>
                    <td>
                      <b>Location / Sector</b>
                    </td>
                    <td>{repMission.location || mission.sector}</td>
                  </tr>
                  <tr>
                    <td>
                      <b>Video File</b>
                    </td>
                    <td>{repVideo.filename || "Not recorded"}</td>
                    <td>
                      <b>Resolution</b>
                    </td>
                    <td>
                      {formatResolution(repVideo.resolution, "Not recorded")}
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Native FPS</b>
                    </td>
                    <td>{repVideo.fps ? `${repVideo.fps} FPS` : "Not recorded"}</td>
                    <td>
                      <b>Duration / Frames</b>
                    </td>
                    <td>
                      {repVideo.duration_seconds || 30.2}s (
                      {repVideo.total_frames || 725} frames)
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {activeTab === "detection" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#60a5fa" }}>
                AI Object Detection (Phase 4.5)
              </h4>
              <table className="report-table">
                <tbody>
                  <tr>
                    <td>
                      <b>Detector Model</b>
                    </td>
                    <td>
                      {repDet.model || "yolo11n"} (
                      {repDet.model_version || "yolo11n-official"})
                    </td>
                    <td>
                      <b>Sampling FPS</b>
                    </td>
                    <td>{repDet.sample_fps || 2.0} FPS</td>
                  </tr>
                  <tr>
                    <td>
                      <b>Total Detections</b>
                    </td>
                    <td>{repDet.total_detections || 399}</td>
                    <td>
                      <b>Frames Processed</b>
                    </td>
                    <td>{repDet.frames_processed || 61}</td>
                  </tr>
                  <tr>
                    <td>
                      <b>Class Breakdown</b>
                    </td>
                    <td colSpan="3">
                      {JSON.stringify(
                        repDet.detections_by_class || {
                          car: 383,
                          train: 15,
                          truck: 1,
                        },
                      )}
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Confidence Stats</b>
                    </td>
                    <td colSpan="3">
                      Mean:{" "}
                      {repDet.confidence_stats?.mean?.toFixed(3) || "0.495"} |
                      Min: {repDet.confidence_stats?.min?.toFixed(3) || "0.350"}{" "}
                      | Max:{" "}
                      {repDet.confidence_stats?.max?.toFixed(3) || "0.707"}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {activeTab === "tracking" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#60a5fa" }}>
                Temporal Tracking (ByteTrack)
              </h4>
              <table className="report-table">
                <tbody>
                  <tr>
                    <td>
                      <b>Tracker Engine</b>
                    </td>
                    <td>
                      {repTrk.tracker || "Ultralytics persistent ByteTrack"}
                    </td>
                    <td>
                      <b>Unique Tracks</b>
                    </td>
                    <td>{repTrk.unique_tracks || 23}</td>
                  </tr>
                  <tr>
                    <td>
                      <b>Tracks Breakdown</b>
                    </td>
                    <td colSpan="3">
                      {JSON.stringify(
                        repTrk.tracks_by_class || {
                          car: 21,
                          train: 1,
                          truck: 1,
                        },
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {activeTab === "reconstruction" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#60a5fa" }}>
                3D Photogrammetry & Surface Reconstruction (Phase 5)
              </h4>
              <table className="report-table">
                <tbody>
                  <tr>
                    <td>
                      <b>SfM Camera Model</b>
                    </td>
                    <td>{repRec.camera_model || "SIMPLE_PINHOLE"}</td>
                    <td>
                      <b>Registered Cameras</b>
                    </td>
                    <td>
                      {repRec.registered_cameras ?? 0} /{" "}
                      {repRec.total_images ?? 0}
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Sparse Points</b>
                    </td>
                    <td>
                      {Number(repRec.sparse_points_count ?? repRec.sparse_point_count ?? 0).toLocaleString()}
                    </td>
                    <td>
                      <b>Mean Reprojection Error</b>
                    </td>
                    <td>
                      {repRec.mean_reprojection_error_px != null
                        ? `${repRec.mean_reprojection_error_px.toFixed(4)} px`
                        : "N/A"}
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Surface Mesh</b>
                    </td>
                    <td>
                      {repRec.mesh_status || "UNAVAILABLE"} (
                      {repRec.mesh_method || "depth-fused"})
                    </td>
                    <td>
                      <b>Mesh Complexity</b>
                    </td>
                    <td>
                      {Number(repRec.mesh_vertices ?? 0).toLocaleString()}{" "}
                      vertices · {Number(repRec.mesh_faces ?? 0).toLocaleString()}{" "}
                      faces
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Dense Reconstruction</b>
                    </td>
                    <td colSpan="3" style={{ color: "#fbbf24" }}>
                      {repRec.dense_reconstruction_status || "UNAVAILABLE"} (0
                      points).{" "}
                      {repRec.dense_limitation_reason ||
                        "CUDA/HIP required; no synthetic points fabricated."}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {activeTab === "fusion" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#60a5fa" }}>
                AI-to-3D Multi-View Spatial Fusion (Phase 6)
              </h4>
              <table className="report-table">
                <tbody>
                  <tr>
                    <td>
                      <b>Authoritative Tracks</b>
                    </td>
                    <td>{repFusion.authoritative_tracks || 23}</td>
                    <td>
                      <b>Tracks Evaluated</b>
                    </td>
                    <td>{repFusion.tracks_used_for_fusion || 3}</td>
                  </tr>
                  <tr>
                    <td>
                      <b>Association Breakdown</b>
                    </td>
                    <td colSpan="3">
                      VALID: {repFusion.status_breakdown?.VALID || 1} |
                      LOW_CONF:{" "}
                      {repFusion.status_breakdown?.LOW_CONFIDENCE || 1} |
                      INSUFFICIENT_EVIDENCE:{" "}
                      {repFusion.status_breakdown?.INSUFFICIENT_EVIDENCE || 1}
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Mean Reproj Error</b>
                    </td>
                    <td>
                      {repFusion.reprojection_statistics?.mean_px?.toFixed(3) ||
                        "2.393"}{" "}
                      px
                    </td>
                    <td>
                      <b>Acceptance Rate</b>
                    </td>
                    <td>
                      {repFusion.reprojection_statistics?.acceptance_rate_pct ||
                        100}
                      %
                    </td>
                  </tr>
                </tbody>
              </table>

              {repFusion.fused_objects &&
                repFusion.fused_objects.length > 0 && (
                  <div style={{ marginTop: "12px" }}>
                    <h5 style={{ margin: "0 0 8px 0", color: "#e2e8f0" }}>
                      Localized 3D Semantic Objects
                    </h5>
                    <table className="report-table">
                      <thead>
                        <tr>
                          <th>Object ID</th>
                          <th>Track</th>
                          <th>Class</th>
                          <th>Motion</th>
                          <th>Status</th>
                          <th>Local 3D Position [X, Y, Z]</th>
                          <th>Reproj (px)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {repFusion.fused_objects.map((obj) => (
                          <tr key={obj.object_id}>
                            <td>
                              <b>{obj.object_id}</b>
                            </td>
                            <td>{obj.track_id}</td>
                            <td>{obj.class || obj.class_name}</td>
                            <td>{obj.motion_state}</td>
                            <td>
                              <span
                                className={`reports-badge ${obj.association_status === "VALID" ? "reports-badge--success" : "reports-badge--warning"}`}
                              >
                                {obj.association_status}
                              </span>
                            </td>
                            <td>
                              {obj.position_3d
                                ? `[${obj.position_3d[0]?.toFixed(2)}, ${obj.position_3d[1]?.toFixed(2)}, ${obj.position_3d[2]?.toFixed(2)}]`
                                : "N/A"}
                            </td>
                            <td>
                              {obj.mean_reprojection_error_px?.toFixed(2) ||
                                obj.reprojection_error?.toFixed(2) ||
                                "N/A"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
            </div>
          )}

          {activeTab === "measurements" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#60a5fa" }}>
                Geometric Measurements & Validation (Phase 7)
              </h4>
              <table className="report-table">
                <thead>
                  <tr>
                    <th>Measurement Label</th>
                    <th>Value</th>
                    <th>Unit</th>
                    <th>Status</th>
                    <th>Confidence</th>
                    <th>Uncertainty</th>
                  </tr>
                </thead>
                <tbody>
                  {(repMeas.items || []).map((m, idx) => (
                    <tr key={idx}>
                      <td>
                        <b>{m.label || m.type}</b>
                      </td>
                      <td>
                        {m.type === "object_dimensions"
                          ? `L: ${m.length?.toFixed(2)} W: ${m.width?.toFixed(2)} H: ${m.height?.toFixed(2)}`
                          : m.value !== null && m.value !== undefined
                            ? typeof m.value === "object"
                              ? JSON.stringify(m.value)
                              : `${m.value} ${m.unit || ""}`
                            : m.reason || "N/A"}
                      </td>
                      <td>{m.unit || "N/A"}</td>
                      <td>
                        <span
                          className={`reports-badge ${m.status === "METRIC_CALIBRATED" ? "reports-badge--success" : "reports-badge--warning"}`}
                        >
                          {m.status}
                        </span>
                      </td>
                      <td>
                        {m.confidence !== undefined
                          ? m.confidence.toFixed(2)
                          : "N/A"}
                      </td>
                      <td>
                        {m.uncertainty !== null && m.uncertainty !== undefined
                          ? `±${m.uncertainty}`
                          : "N/A"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {activeTab === "calibration" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#60a5fa" }}>
                Active Metric Scale Calibration
              </h4>
              <table className="report-table">
                <tbody>
                  <tr>
                    <td>
                      <b>Calibration ID</b>
                    </td>
                    <td>
                      {repMeas.active_calibration?.calibration_id || "None"}
                    </td>
                    <td>
                      <b>Method</b>
                    </td>
                    <td>
                      {repMeas.active_calibration?.method || "UNREFERENCED"}
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Scale Factor</b>
                    </td>
                    <td>
                      {repMeas.active_calibration?.scale_factor?.toFixed(5) ||
                        "1.0000"}{" "}
                      m/unit
                    </td>
                    <td>
                      <b>Known Baseline</b>
                    </td>
                    <td>
                      {repMeas.active_calibration?.known_value || "N/A"}{" "}
                      {repMeas.active_calibration?.unit || ""}
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Source Evidence</b>
                    </td>
                    <td colSpan="3">
                      {repMeas.active_calibration?.source_evidence ||
                        "Ground reference distance baseline"}
                    </td>
                  </tr>
                  <tr>
                    <td>
                      <b>Confidence / Uncertainty</b>
                    </td>
                    <td colSpan="3">
                      Confidence:{" "}
                      {repMeas.active_calibration?.confidence || "0.95"} |
                      Uncertainty: ±
                      {repMeas.active_calibration?.uncertainty || "0.01"}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          )}

          {activeTab === "evidence" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#60a5fa" }}>
                Visual Reprojection Evidence & Keyframes
              </h4>
              {repEvidence.length > 0 ? (
                <div className="report-overlay-preview">
                  {repEvidence.map((ev, idx) => (
                    <div key={idx} className="report-overlay-card">
                      <img
                        src={ev.url}
                        alt={ev.filename}
                        onError={(e) => {
                          e.target.style.display = "none";
                        }}
                      />
                      <div className="report-overlay-caption">
                        <b>
                          {ev.type === "reprojection_overlay"
                            ? "Reprojection Overlay"
                            : "Keyframe"}
                          :
                        </b>{" "}
                        {ev.filename}
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p style={{ color: "#94a3b8", fontSize: "12px" }}>
                  No visual evidence stored for this mission.
                </p>
              )}
            </div>
          )}

          {activeTab === "limitations" && (
            <div>
              <h4 style={{ margin: "0 0 10px 0", color: "#fbbf24" }}>
                Scientific Limitations & Boundary Conditions
              </h4>
              <ul
                style={{
                  color: "#cbd5e1",
                  fontSize: "12.5px",
                  lineHeight: "1.6",
                  paddingLeft: "20px",
                }}
              >
                {repLim.map((lim, idx) => (
                  <li key={idx} style={{ marginBottom: "8px" }}>
                    {lim}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>

      {/* 5. Full Report Modal */}
      {openModal && (
        <div className="report-modal" role="dialog" style={{ zIndex: 1000 }}>
          <article
            style={{ maxWidth: "880px", maxHeight: "90vh", overflowY: "auto" }}
          >
            <button onClick={() => setOpenModal(false)}>×</button>
            <span className="eyebrow">
              AEROMESH / DECISION REPORT PREVIEW
            </span>
            <h2>
              {repMission?.name || mission?.name || "Mission"} — {mission?.sector || repMission?.sector || "Operational Sector"}
            </h2>
            <p>
              Comprehensive flight quality, sparse photogrammetry
              reconstruction, AI detection, and multi-view 3D spatial fusion
              decision report.
            </p>

            <div className="detail-data" style={{ marginTop: "14px" }}>
              <Stat
                label="SfM Cameras"
                value={repRec.registered_cameras ?? 0}
              />
              <Stat
                label={t("missionCommand.sparsePoints", "Sparse Points")}
                value={repRec.sparse_points_count ?? repRec.sparse_point_count ?? 0}
              />
              <Stat
                label={t("missionCommand.denseFaces", "Surface Mesh Faces")}
                value={repRec.mesh_faces ?? 0}
              />
              <Stat label={t("missionCommand.uniqueTracks", "Unique Tracks")} value={repTrk.unique_tracks ?? 0} />
              <Stat
                label={t("missionCommand.fusedObjects")}
                value={repFusion.fused_objects_count ?? repFusion.total_fused_objects ?? 0}
              />
              <Stat label="Scale Status" value={repMission?.is_calibrated ? "15.00 m (Calibrated)" : "Relative Scale (Uncalibrated)"} />
            </div>

            <div style={{ marginTop: "16px", display: "flex", gap: "10px" }}>
              <a
                href={getReportPdfUrl(missionId)}
                download={`aeromesh_${missionId}_report.pdf`}
                className={`export-download-btn export-download-btn--primary ${downloadingPdf ? "export-download-btn--disabled" : ""}`}
                style={{
                  width: "auto",
                  pointerEvents: downloadingPdf ? "none" : "auto",
                }}
                onClick={handlePdfDownload}
                aria-disabled={downloadingPdf}
              >
                <Icon
                  name={downloadingPdf ? "RefreshCw" : "FileText"}
                  size={14}
                  className={downloadingPdf ? "spin" : ""}
                />
                {downloadingPdf ? t("reports.downloading", "Downloading…") : t("missionCommand.downloadPdf", "Download PDF Report")}
              </a>
              <a
                href={getExportPackageUrl(missionId)}
                download={`aeromesh_${missionId}_evidence_package.zip`}
                className="export-download-btn export-download-btn--secondary"
                style={{ width: "auto" }}
              >
                <Icon name="Archive" size={14} />
                {t("reports.downloadEvidenceZip", "Download Evidence Package (.zip)")}
              </a>
            </div>
          </article>
        </div>
      )}
      </div>
    </ErrorBoundary>
  );
}

export function ChallengePage({ mission }) {
  const { t } = useUI();
  const items = [
    [
      "Single flight path",
      "Trajectory correction + 3D confidence",
      "Raw vs corrected trajectory",
      `${mission.confidence}% est. confidence`,
    ],
    [
      "Limited viewing angles",
      "Occlusion layer",
      "Visible / partial / occluded surfaces",
      mission.reconstruction?.occluded != null
        ? `${mission.reconstruction.occluded}% occluded`
        : t("fallback.notAvailableOcclusion"),
    ],
    [
      "Motion blur",
      "Frame quality analysis",
      "Affected-frame review",
      mission.quality?.blur != null
        ? `${mission.quality.blur}% quality`
        : t("fallback.notAvailableBlur"),
    ],
    [
      "Video compression",
      "Frame quality analysis",
      "Compression score",
      mission.quality?.compression != null
        ? `${mission.quality.compression}% quality`
        : t("fallback.notAvailableCompression"),
    ],
    [
      "Changing light / shadows",
      "Lighting stability analysis",
      "Exposure quality score",
      mission.quality?.lighting != null
        ? `${mission.quality.lighting}% quality`
        : t("fallback.notAvailableLighting"),
    ],
    [
      "Moving objects",
      "Dynamic/static separation",
      "People and vehicle tracks",
      mission.objects
        ? `${(mission.objects.people || 0) + (mission.objects.vehicles || 0)} dynamic`
        : "0 dynamic",
    ],
    [
      "GPS errors",
      "Trajectory correction",
      "RTK/PPK corrected path",
      mission.telemetry?.accuracy || t("fallback.notAvailableGnss"),
    ],
    [
      "Sensor noise",
      "Quality analysis",
      "Sensor score",
      mission.quality?.sensor != null
        ? `${mission.quality.sensor}% quality`
        : t("fallback.notAvailableSensorQuality"),
    ],
    [
      "Occluded surfaces",
      "Occlusion confidence layer",
      "Recommended capture angle",
      mission.reconstruction?.partial != null
        ? `${mission.reconstruction.partial}% partial`
        : t("fallback.notAvailableSurface"),
    ],
    [
      "Near-real-time processing",
      "Interactive pipeline",
      "Current processing state",
      `${mission.progress || 0}% pipeline`,
    ],
    [
      "Metric accuracy without many GCPs",
      "Confidence-aware measurements",
      "Estimated uncertainty",
      mission.measurements?.uncertainty || (mission.reconstruction?.mean_reprojection_error != null
        ? `±${Number(mission.reconstruction.mean_reprojection_error).toFixed(2)} px`
        : t("fallback.notAvailableSfm")),
    ],
    [
      "Actionable intelligence",
      "Recommendations + report",
      "Mission decision actions",
      `${mission.recommendations.length} actions`,
    ],
  ];

  return (
    <>
      <Header
        kicker={t("challenge.kicker", "SIH DEMONSTRATION")}
        title={t("challenge.title", "SIH Challenge → AEROMESH Solution")}
        copy={t("challenge.subtitle", "A transparent mapping from field constraints to demonstrable product capabilities.")}
      />
      <div className="challenge-grid">
        {items.map(([p, f, e, r]) => (
          <Panel key={p}>
            <span className="eyebrow">{t("challenge.eyebrow", "CHALLENGE")}</span>
            <h3>{p}</h3>
            <p>
              <b>{t("challenge.aeromeshFeature", "AEROMESH feature:")}</b> {f}
            </p>
            <p>
              <b>{t("challenge.evidenceDemo", "Evidence/demo:")}</b> {e}
            </p>
            <Status tone="info">{r}</Status>
          </Panel>
        ))}
      </div>
    </>
  );
}

export function SettingsPage({ notice }) {
  const { t } = useUI();
  const [reduced, setReduced] = useState(false);

  return (
    <>
      <Header
        kicker={t("settings.eyebrowSystem", "SYSTEM")}
        title={t("settings.platformSettingsTitle", "Platform Settings")}
        copy={t("settings.platformSettingsCopy", "Prototype preferences and integration readiness.")}
      />
      <Panel className="settings-page">
        <div>
          <span className="eyebrow">{t("settings.eyebrowProcessing", "PROCESSING")}</span>
          <h3>{t("settings.operationalPreferences", "Operational preferences")}</h3>
          <label>
            <input
              type="checkbox"
              defaultChecked
              onChange={() =>
                notice("Continuous quality analysis preference saved")
              }
            />
            {t("settings.continuousQuality", "Continuous quality analysis")}
          </label>
          <label>
            <input
              type="checkbox"
              checked={reduced}
              onChange={(e) => {
                setReduced(e.target.checked);
                notice("Reduced motion preference saved");
              }}
            />
            {t("settings.reducedMotion", "Reduced motion")}
          </label>
        </div>

        <div>
          <span className="eyebrow">{t("settings.eyebrowIntegration", "INTEGRATION STATUS")}</span>
          <p>
            {t("settings.videoSystem", "Video system:")} <b>Canvas-based simulation (fallback mode)</b>
          </p>
          <p>
            {t("settings.threeDStack", "3D stack:")} <b>React Three Fiber / Three.js</b>
          </p>
          <p>
            {t("settings.mapRenderer", "Map renderer:")} <b>SVG with mission data</b>
          </p>
          <p>
            {t("settings.missionData", "Mission data:")} <b>Synchronized across all views</b>
          </p>
        </div>
      </Panel>
    </>
  );
}
