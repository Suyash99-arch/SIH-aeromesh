import { useState, useEffect } from "react";
import AuthModal from "../auth/AuthModal";
import { fetchHealthWithRetry } from "../../api/missions";
import UIControlsToolbar from "./UIControlsToolbar";
import { useUI } from "../../context/UIContext";
import { Search } from "lucide-react";

/** Poll /api/v1/health every 30s; returns { ok, label } */
function useHealthStatus(language) {
  const [health, setHealth] = useState({ ok: null, label: "WAKING UP SERVER" });

  useEffect(() => {
    let cancelled = false;
    const check = async () => {
      setHealth({ ok: null, label: "WAKING UP SERVER" });
      const json = await fetchHealthWithRetry((state) => {
        if (!cancelled && state === "waking") setHealth({ ok: null, label: "WAKING UP SERVER" });
      });
      if (!cancelled) setHealth({ ok: Boolean(json), label: json ? "ONLINE" : "OFFLINE" });
    };
    check();
    const id = setInterval(check, 60_000);
    return () => { cancelled = true; clearInterval(id); };
  }, [language]);

  return health;
}
export default function Topbar({
  title,
  notice,
  mission,
  onOpenMissions,
  currentUser,
  onOpenProfile,
  onOpenAuth,
  onOpenCommandPalette,
}) {
  const { t, language } = useUI();
  const health = useHealthStatus(language);

  const isGuest = Boolean(currentUser?.is_guest || currentUser?.portal_type === "GUEST" || currentUser?.role === "GUEST");

  const getRoleBadgeStyle = (role) => {
    if (isGuest || role === "GUEST") {
      return { background: "rgba(251, 191, 36, 0.2)", color: "#fbbf24", border: "1px solid rgba(251, 191, 36, 0.4)" };
    }
    switch (role) {
      case "ADMIN":
        return { background: "rgba(168, 85, 247, 0.2)", color: "#c084fc", border: "1px solid rgba(168, 85, 247, 0.4)" };
      case "ANALYST":
        return { background: "rgba(14, 165, 233, 0.2)", color: "#38bdf8", border: "1px solid rgba(14, 165, 233, 0.4)" };
      default:
        return { background: "rgba(34, 197, 94, 0.2)", color: "#4ade80", border: "1px solid rgba(34, 197, 94, 0.4)" };
    }
  };

  // Derive initials from full_name only; never fall back to fake names
  const initials = isGuest
    ? "G"
    : currentUser?.full_name
    ? currentUser.full_name.split(" ").map((n) => n[0]).join("").toUpperCase().slice(0, 2)
    : currentUser?.email
    ? currentUser.email.slice(0, 2).toUpperCase()
    : "?";

  const displayName = isGuest
    ? "Guest"
    : (currentUser?.full_name || currentUser?.email || t("auth.login"));
  const displayRole = isGuest ? "GUEST" : (currentUser?.role || "");

  const handleOperatorClick = () => {
    if (currentUser) {
      if (onOpenProfile) onOpenProfile();
    } else {
      if (onOpenAuth) onOpenAuth();
    }
  };

  const healthColor = health.ok === true ? "#4ade80" : health.ok === false ? "#f87171" : "#fbbf24";

  return (
    <header className="topbar">
      <div className="crumbs">
        <span className="crumb-home" style={{ cursor: "pointer" }} onClick={onOpenMissions} title={t("dashboard.allMissions")}>
          {t("nav.dashboard")}
        </span>
          <i className="crumb-separator">/</i>
        <button
          type="button"
          onClick={onOpenMissions}
          title={t("selector.title")}
          style={{
            background: "transparent", border: "none", color: "var(--color-primary-400, #38bdf8)",
            cursor: "pointer", fontWeight: 600, padding: 0, font: "inherit",
            display: "inline-flex", alignItems: "center", gap: "6px",
          }}
        >
            <span className="crumb-mission-name">{mission?.name || t("nav.activeMission")}</span>
          {["processing", "queued", "running"].includes(String(mission?.status || "").toLowerCase()) && (
            <span style={{
              fontSize: "0.65rem", padding: "1px 5px",
              background: "rgba(14, 165, 233, 0.25)", border: "1px solid rgba(14, 165, 233, 0.5)",
              color: "#38bdf8", borderRadius: "3px",
            }}>
              {t("stages.PROCESSING")} {mission.progress ? `${mission.progress}%` : ""}
            </span>
          )}
        </button>
        <i className="crumb-separator">/</i>
        <strong className="crumb-title">{title}</strong>
      </div>

      <div className="top-actions" style={{ display: "flex", alignItems: "center", gap: "14px" }}>
        <button className="shell-command-trigger" type="button" onClick={onOpenCommandPalette} title={t("commandPalette.title")}>
          <Search size={15} aria-hidden="true" /><span>{t("commandPalette.title")}</span><kbd>{t("commandPalette.shortcut")}</kbd>
        </button>
        <UIControlsToolbar />

        {/* Health badge — driven by /api/v1/health, never hardcoded */}
        <span
          className="systems"
          title={`Backend health: ${health.label}`}
          style={{ color: healthColor, display: "flex", alignItems: "center", gap: "5px" }}
        >
          <i
            style={{
              width: "7px", height: "7px", borderRadius: "50%",
              background: healthColor, display: "inline-block", flexShrink: 0,
            }}
          />
          {health.label}
        </span>

        <button
          id="topbar-operator-btn"
          className="operator"
          onClick={handleOperatorClick}
          type="button"
          title={currentUser ? "Click to view profile and session" : "Click to log in"}
          style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}
        >
          <span className="operator-avatar">{initials}</span>
          {currentUser && <span className="operator-name" style={{ whiteSpace: "nowrap" }}>{displayName}</span>}
          {currentUser ? (
            displayRole ? (
              <span style={{
                ...getRoleBadgeStyle(displayRole),
                fontSize: "0.68rem", fontWeight: 700, padding: "2px 6px",
                borderRadius: "4px", marginLeft: "4px", textTransform: "uppercase", letterSpacing: "0.04em",
              }}>
                {displayRole}
              </span>
            ) : null
          ) : (
            <span style={{
              background: "rgba(56, 189, 248, 0.15)", color: "#38bdf8",
              border: "1px solid rgba(56, 189, 248, 0.3)",
              fontSize: "0.68rem", fontWeight: 700, padding: "2px 6px",
              borderRadius: "4px", marginLeft: "4px",
            }}>
              {t("auth.login")}
            </span>
          )}
        </button>
      </div>
    </header>
  );
}
