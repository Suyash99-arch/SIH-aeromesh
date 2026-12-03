import { getStoredUser } from "../api/missions";

export default function AwaitingComputeBanner({ mission }) {
  const missionId = mission?.id || mission?._id || "<mission-id>";
  const videoUrl = mission?.assets?.video || mission?.video?.url || "";
  const workerOnline = mission?.pipeline?.workerOnline ?? mission?.pipeline?.worker_online ?? null;
  const user = getStoredUser();
  const isAdmin = String(user?.role || "").toUpperCase() === "ADMIN";
  const isOwner = Boolean(
    user &&
      ((user.id && mission?.owner_id && user.id === mission.owner_id) ||
        (user.email && mission?.created_by && user.email === mission.created_by)),
  );
  const canManageWorker = isAdmin || isOwner;
  const durSec = Number(mission?.video?.duration_seconds || 0);
  const estMinutes = Math.max(2, Math.min(20, Math.round((durSec > 0 ? durSec * 0.25 + 60 : 240) / 60)));
  const publishCmd = `python scripts/publish_mission_to_cloud.py --mission-id ${missionId} --email <your-email>`;

  return (
    <div
      className="awaiting-compute-banner runtime-capability-notice"
      role="status"
      data-testid="awaiting-compute-banner"
      style={{
        marginTop: "12px",
        padding: "14px 16px",
        borderRadius: "10px",
        border: "1px solid rgba(56, 189, 248, 0.35)",
        background: "rgba(14, 165, 233, 0.08)",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
        <strong style={{ fontSize: "13px", color: "var(--text, #f8fafc)" }}>
          {`Your video is queued and will be processed automatically (about ${estMinutes} minutes).`}
        </strong>
        <span
          data-testid="worker-online-indicator"
          style={{
            fontSize: "11px",
            fontWeight: 600,
            padding: "3px 8px",
            borderRadius: "999px",
            border: workerOnline === true ? "1px solid rgba(74, 222, 128, 0.45)" : "1px solid rgba(251, 191, 36, 0.45)",
            background: workerOnline === true ? "rgba(34, 197, 94, 0.14)" : "rgba(245, 158, 11, 0.14)",
            color: workerOnline === true ? "#4ade80" : "#fbbf24",
          }}
        >
          {workerOnline === true ? "Processing worker: Online" : "Processing worker: Offline"}
        </span>
      </div>

      {workerOnline === false && (
        <div style={{ fontSize: "12px", color: "#fbbf24" }}>
          No worker online, your job will start when one is available.
        </div>
      )}

      {canManageWorker && (
        <>
          <div style={{ fontSize: "12px", color: "var(--text-secondary, #94a3b8)", lineHeight: 1.5 }}>
            1. <strong>Run ONE of these in the project folder</strong> (Leave this window open):
          </div>
          <div style={{ display: "grid", gap: "6px" }}>
            <code
              data-testid="worker-cmd-npm"
              style={{
                display: "block",
                padding: "8px 10px",
                borderRadius: "6px",
                background: "rgba(15, 23, 42, 0.7)",
                color: "#7dd3fc",
                fontSize: "12px",
                overflowX: "auto",
                userSelect: "all",
              }}
            >
              npm run worker
            </code>
            <code
              data-testid="worker-cmd-bat"
              style={{
                display: "block",
                padding: "8px 10px",
                borderRadius: "6px",
                background: "rgba(15, 23, 42, 0.7)",
                color: "#7dd3fc",
                fontSize: "12px",
                overflowX: "auto",
                userSelect: "all",
              }}
            >
              scripts\start_worker.bat
            </code>
          </div>
          <div style={{ fontSize: "12px", color: "var(--text-secondary, #94a3b8)", lineHeight: 1.5 }}>
            2. Or publish a locally-completed bundle manually (prompts securely for password):
          </div>
          <code
            style={{
              display: "block",
              padding: "8px 10px",
              borderRadius: "6px",
              background: "rgba(15, 23, 42, 0.7)",
              color: "#7dd3fc",
              fontSize: "11px",
              overflowX: "auto",
              userSelect: "all",
            }}
          >
            {publishCmd}
          </code>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", fontSize: "12px", marginTop: "2px" }}>
            <a
              href="https://github.com/Suyash99-arch/SIH-aeromesh/blob/main/docs/PERSISTENCE_SETUP.md"
              target="_blank"
              rel="noreferrer"
              style={{ color: "#38bdf8", textDecoration: "underline" }}
            >
              Worker &amp; publish docs
            </a>
            {videoUrl && (
              <a
                href={videoUrl}
                target="_blank"
                rel="noreferrer"
                download
                style={{ color: "#38bdf8", textDecoration: "underline" }}
              >
                Download source video for local processing
              </a>
            )}
          </div>
        </>
      )}
    </div>
  );
}
