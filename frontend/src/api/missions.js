/**
 * Shared mission state management
 * Single source of truth for all mission data
 */

import { missions as seededMissions } from "../data/missions.js";
import { formatApiError } from "../utils/errorUtils.js";
import { joinApiUrl } from "./url.js";
export { formatApiError };

export function getApiBase() {
  const envUrl =
    (typeof import.meta !== "undefined" &&
      import.meta.env?.VITE_API_BASE_URL) || "/api/v1";
  const clean = String(envUrl).replace(/\/+$/, "");
  if (clean.endsWith("/api/v1")) {
    return clean;
  }
  if (clean.endsWith("/api")) {
    return `${clean}/v1`;
  }
  return `${clean}/api/v1`;
}


export const API_BASE = getApiBase();
function rejectObjectMissionPath(endpoint) {
  let decodedEndpoint = String(endpoint);
  try {
    decodedEndpoint = decodeURIComponent(decodedEndpoint);
  } catch {
    // Keep the original endpoint for the placeholder check.
  }
  if (/\[object\s+object\]/iu.test(decodedEndpoint)) {
    throw new Error("Invalid mission ID. Please select a mission and try again.");
  }
}

export function normalizeMissionId(value) {
  const candidate = typeof value === "string"
    ? value
    : value && typeof value === "object" && !Array.isArray(value)
      ? (typeof value.id === "string" ? value.id : value.mission_id)
      : null;
  if (typeof candidate !== "string" || !candidate.trim() || /\[object\s+object\]/iu.test(candidate)) {
    throw new Error("Invalid mission ID. Please select a mission and try again.");
  }
  return candidate.trim();
}

export const apiUrl = (endpoint) => {
  rejectObjectMissionPath(endpoint);
  return joinApiUrl(API_BASE, endpoint);
};
export const apiFetch = (endpoint, options) => {
  rejectObjectMissionPath(endpoint);
  return window.fetch(apiUrl(endpoint), options);
};

/**
 * Safely parse a fetch Response as JSON.
 * Handles: empty body, 204 No Content, non-JSON content types, parse errors.
 * Returns fallback (default: null) on any parsing failure.
 */
export async function safeJsonParse(response, fallback = null) {
  if (!response) return fallback;
  if (!response.ok) {
    console.warn(`[API] Response HTTP ${response.status} for ${response.url}`);
    // Try to parse error body for detail
    try {
      const text = await response.text();
      if (text) return JSON.parse(text);
    } catch { /* ignore */ }
    return fallback;
  }
  try {
    const text = await response.text();
    if (!text || !text.trim()) return fallback;
    return JSON.parse(text);
  } catch (err) {
    console.warn(`[API] JSON parse failed for ${response.url}:`, err);
    return fallback;
  }
}

export const BACKEND_URL = API_BASE.replace(/\/api(\/v1)?$/, "");

export function getUploadBase() {
  const envUpload = typeof import.meta !== "undefined" && import.meta.env?.VITE_UPLOAD_BASE_URL;
  if (envUpload) {
    const clean = String(envUpload).replace(/\/+$/, "");
    return clean.endsWith("/api/v1") ? clean : `${clean}/api/v1`;
  }
  return API_BASE;
}
export const UPLOAD_BASE = getUploadBase();

let authInitializationComplete = false;
let resolveAuthInitialization;
const authInitialization = new Promise((resolve) => { resolveAuthInitialization = resolve; });

export function markAuthInitializationComplete() {
  if (authInitializationComplete) return;
  authInitializationComplete = true;
  resolveAuthInitialization(true);
}

export function waitForAuthInitialization(timeoutMs = 2000) {
  if (authInitializationComplete) return Promise.resolve(true);
  return Promise.race([
    authInitialization,
    wait(timeoutMs).then(() => false),
  ]);
}

export async function getUploadConfig() {
  const response = await apiFetch(`/config`, { headers: getAuthHeaders() });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(formatApiError(data) || "Unable to load video upload limits.");
  }
  return data;
}

const fallbackMission = {
  id: "",
  name: "Untitled mission",
  sector: "Not set",
  location: "Not set",
  status: "ready",
  priority: "medium",
  type: "Single-Pass Aerial Reconstruction",
  drone: "AERO-X4",
  coverage: "0.00 km²",
  duration: "—",
  frames: 0,
  progress: 0,
  confidence: 0,
  objects: {
    total: 0,
    people: 0,
    vehicles: 0,
    structures: 0,
    hazards: 0,
  },
  telemetry: null,
  quality: null,
  reconstruction: {
    kind: "single-pass",
    points: "0",
    texture: "0%",
    visible: 0,
    partial: 0,
    occluded: 0,
  },
  measurements: {
    distance: "0 m",
    area: "0 m²",
    height: "0 m",
    length: "0 m",
    width: "0 m",
    confidence: "0%",
    uncertainty: "N/A",
  },
  findings: [],
  recommendations: ["Upload an aerial video to initiate photogrammetric reconstruction."],
};

export const MEDIA_BASE_URL = (import.meta.env?.VITE_MEDIA_BASE_URL || "").trim().replace(/\/+$/, "") || BACKEND_URL;

export function resolveAssetUrl(url) {
  return joinApiUrl(BACKEND_URL, url);
}

export function resolveMediaUrl(url) {
  return joinApiUrl(MEDIA_BASE_URL, url);
}

export async function fetchArtifactsStatus(missionId) {
  const id = normalizeMissionId(missionId);
  try {
    const res = await apiFetch(`/missions/${id}/artifacts`, {
      headers: getAuthHeaders(),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

function normalizeMission(rawMission = {}) {
  const mId = rawMission.id || rawMission.mission_id || "";
  const baseDefaults = fallbackMission;
  const missionStatus = String(rawMission.status || "").toLowerCase();
  const videoMeta = rawMission.video && typeof rawMission.video === "object" ? rawMission.video : {};
  const uploadedStatuses = new Set([
    "video_uploaded", "queued", "processing", "running",
    "partial", "complete", "completed", "reconstruction_ready",
  ]);
  const hasExplicitVideoAsset = Boolean(
    rawMission.video_path || videoMeta.size_bytes > 0 || videoMeta.size_mb > 0 ||
    (videoMeta.filename && videoMeta.filename !== "mission_video.mp4" && videoMeta.filename !== "video.mp4") ||
    [videoMeta.url, videoMeta.original_url, rawMission.videoUrl, rawMission.assets?.video]
      .some((url) => typeof url === "string" && url && !/\/missions\/[^/]+\/video(?:\/proxy)?(?:\?|$)/.test(url)),
  );
  const videoUploaded = uploadedStatuses.has(missionStatus) || hasExplicitVideoAsset;
  const videoUrl = videoUploaded ? (
    videoMeta.url ||
    videoMeta.original_url ||
    videoMeta.proxy_url ||
    rawMission.videoUrl ||
    rawMission.assets?.video ||
    (mId
      ? `/api/v1/missions/${mId}/video`
      : "")) : "";

  let duration = rawMission.duration;
  const durationSec =
    rawMission.video?.duration_seconds ??
    rawMission.video?.durationSeconds ??
    rawMission.durationSeconds;
  if (!duration || duration === "00:00" || duration === "—") {
    if (typeof durationSec === "number" && durationSec > 0) {
      const mins = Math.floor(durationSec / 60);
      const secs = Math.round(durationSec % 60);
      duration = `${mins.toString().padStart(2, "0")}:${secs.toString().padStart(2, "0")}`;
    } else {
      duration = baseDefaults.duration || "—";
    }
  }

  const frames =
    rawMission.frames ||
    rawMission.video?.total_frames ||
    rawMission.video?.totalFrames ||
    0;

  let objectsObj = {
    ...baseDefaults.objects,
    ...(rawMission.canonical_summary?.objects || {}),
    ...(rawMission.objects || {}),
  };
  const detByClass =
    rawMission.detection?.detections_by_class ||
    rawMission.tracking?.tracks_by_class ||
    rawMission.det_by_class ||
    rawMission.detections_by_class ||
    {};
  if ((!objectsObj.total || objectsObj.total === 0 || (!objectsObj.people && !objectsObj.vehicles)) && Object.keys(detByClass).length > 0) {
    const peopleCount = Object.entries(detByClass).reduce((acc, [k, v]) => ["person", "pedestrian", "people", "human"].includes(k.toLowerCase()) ? acc + Number(v) : acc, 0);
    const vehicleClasses = ["car", "van", "truck", "bus", "tricycle", "motorcycle", "bicycle", "vehicle", "automobile"];
    const vehiclesCount = Object.entries(detByClass).reduce((acc, [k, v]) => vehicleClasses.some(vc => k.toLowerCase().includes(vc)) ? acc + Number(v) : acc, 0);
    const structuresCount = Object.entries(detByClass).reduce((acc, [k, v]) => ["building", "structure", "house", "tower", "bridge", "roof"].some(sc => k.toLowerCase().includes(sc)) ? acc + Number(v) : acc, 0);
    const hazardsCount = Object.entries(detByClass).reduce((acc, [k, v]) => ["hazard", "fire", "smoke", "debris", "flood"].some(hc => k.toLowerCase().includes(hc)) ? acc + Number(v) : acc, 0);
    const totalCount = Object.values(detByClass).reduce((acc, v) => acc + Number(v), 0);
    objectsObj = {
      total: totalCount || objectsObj.total,
      people: peopleCount || objectsObj.people,
      vehicles: vehiclesCount || objectsObj.vehicles,
      structures: structuresCount || objectsObj.structures,
      hazards: hazardsCount || objectsObj.hazards,
    };
  }

  let normalizedProgress = 0;
  if (typeof rawMission.progress === "number") {
    normalizedProgress = rawMission.progress;
  } else if (typeof rawMission.progress === "object" && rawMission.progress !== null) {
    normalizedProgress = typeof rawMission.progress.progress === "number" ? rawMission.progress.progress : 0;
  } else if (typeof rawMission.progress === "string") {
    normalizedProgress = parseFloat(rawMission.progress) || 0;
  }

  const mission = {
    ...baseDefaults,
    ...rawMission,
    id: mId,
    frames,
    duration,
    progress: normalizedProgress,
    video: {
      ...videoMeta,
      uploaded: videoUploaded,
      url: resolveMediaUrl(videoUrl),
      proxy_url: videoUploaded ? resolveMediaUrl(videoMeta.proxy_url || (mId ? `/api/v1/missions/${mId}/video/proxy` : "")) : "",
      original_url: videoUploaded ? resolveMediaUrl(videoMeta.original_url || videoUrl) : "",
    },
    objects: objectsObj,
    telemetry: (rawMission.telemetry && Object.keys(rawMission.telemetry).length > 0)
      ? rawMission.telemetry
      : null,
    quality: (rawMission.quality && Object.keys(rawMission.quality).length > 0)
      ? rawMission.quality
      : ((rawMission.frameQuality?.summary || rawMission.frameQuality?.average) && Object.keys(rawMission.frameQuality?.summary || rawMission.frameQuality?.average || {}).length > 0)
      ? {
          sharpness: Math.round((rawMission.frameQuality.summary || rawMission.frameQuality.average).sharpness || 0),
          brightness: Math.round((rawMission.frameQuality.summary || rawMission.frameQuality.average).lighting || (rawMission.frameQuality.summary || rawMission.frameQuality.average).brightness || 0),
          contrast: Math.round((rawMission.frameQuality.summary || rawMission.frameQuality.average).compression || (rawMission.frameQuality.summary || rawMission.frameQuality.average).contrast || 0),
          overall: Math.round((rawMission.frameQuality.summary || rawMission.frameQuality.average).overall || 0),
          motion_blur: Math.round((rawMission.frameQuality.summary || rawMission.frameQuality.average).motion_blur || 0),
          samples: rawMission.frameQuality?.samples || rawMission.frameQuality?.timeseries || [],
        }
      : null,
    reconstruction: {
      ...baseDefaults.reconstruction,
      ...(rawMission.reconstruction || {}),
      camera_poses: rawMission.camera_poses || rawMission.reconstruction?.camera_poses || [],
      mean_reprojection_error:
        rawMission.mean_reprojection_error ??
        rawMission.reconstruction?.mean_reprojection_error ??
        rawMission.sparse_reconstruction?.mean_reprojection_error_px ??
        null,
    },
    measurements: {
      ...baseDefaults.measurements,
      ...(rawMission.measurements || {}),
    },
    findings: Array.isArray(rawMission.findings)
      ? rawMission.findings
      : (baseDefaults.findings || []),
    recommendations: Array.isArray(rawMission.recommendations)
      ? rawMission.recommendations
      : (baseDefaults.recommendations || fallbackMission.recommendations),
    assets: {
      ...(baseDefaults.assets || {}),
      ...(rawMission.assets || {}),
      video: videoUploaded ? resolveMediaUrl(videoUrl || rawMission.assets?.video || "") : "",
      video_proxy: videoUploaded ? resolveMediaUrl(rawMission.assets?.video_proxy || videoMeta.proxy_url || (mId ? `/api/v1/missions/${mId}/video/proxy` : "")) : "",
      pointCloud: resolveMediaUrl(
        rawMission.reconstruction?.point_cloud_url ||
          rawMission.assets?.pointCloud ||
          "",
      ),
      mesh: resolveMediaUrl(
        rawMission.reconstruction?.mesh_url ||
          rawMission.assets?.mesh ||
          "",
      ),
    },
  };

  if (!mission.sector && mission.location) {
    mission.sector = mission.location;
  }

  if (!mission.type && mission.missionType) {
    mission.type = mission.missionType;
  }

  return mission;
}

// Mission state cache and log throttle
const missionCache = new Map();
const missionRequestPromises = new Map();
const loggedMissionStates = new Map();
let missionListCache = { identity: null, data: null };
let healthySince = 0;
let lastHealthCheckAt = 0;
let lastHealthPayload = null;
let inFlightHealthPromise = null;
const MIN_HEALTH_INTERVAL_MS = 15_000;

function getMissionCacheIdentity() {
  const user = getStoredUser();
  return `${user?.id || user?.email || "anonymous"}:${user?.portal_type || ""}`;
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(response) {
  const raw = response?.headers?.get?.("Retry-After");
  if (!raw) return 0;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const dateMs = Date.parse(raw);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : 0;
}

function isHtmlErrorBody(text) {
  const sample = String(text || "").trim().slice(0, 300).toLowerCase();
  return sample.startsWith("<!doctype") || sample.startsWith("<html") || sample.includes("just a moment") || sample.includes("router_external_target_error");
}

export async function fetchHealthWithRetry(onState = () => {}) {
  if (Date.now() - healthySince < 30_000 && lastHealthPayload) {
    return lastHealthPayload;
  }
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    return lastHealthPayload;
  }
  if (Date.now() - lastHealthCheckAt < MIN_HEALTH_INTERVAL_MS && lastHealthPayload) {
    return lastHealthPayload;
  }
  if (inFlightHealthPromise) {
    return inFlightHealthPromise;
  }

  inFlightHealthPromise = (async () => {
    const backoffMs = [0, 15_000, 20_000, 30_000];
    for (let attempt = 0; attempt < backoffMs.length; attempt += 1) {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        return lastHealthPayload;
      }
      if (attempt > 0) {
        onState("waking");
        const jitter = 0.8 + Math.random() * 0.4;
        await wait(Math.round(backoffMs[attempt] * jitter));
      }
      try {
        lastHealthCheckAt = Date.now();
        const response = await apiFetch(`/health`, {
          headers: getAuthHeaders(),
          credentials: "include",
        });
        if (response.ok) {
          const health = await response.json();
          if (health?.status === "healthy" || health?.ok === true || health?.backend === "ready") {
            healthySince = Date.now();
            lastHealthPayload = health;
            return health;
          }
        } else if (response.status === 429 || (response.status >= 502 && response.status <= 504)) {
          const retryMs = parseRetryAfterMs(response);
          if (retryMs > 0) await wait(Math.min(retryMs, 60_000));
        }
      } catch {
        // Render free instances may take up to a minute to wake.
      }
    }
    healthySince = 0;
    lastHealthPayload = null;
    return null;
  })().finally(() => {
    inFlightHealthPromise = null;
  });

  return inFlightHealthPromise;
}

const getSeededMission = (missionId) =>
  seededMissions.find((mission) => mission.id === missionId);

async function parseResponse(response) {
  const contentType = response.headers.get("content-type") || "";

  if (!response.ok) {
    if (response.status === 429 || (response.status >= 502 && response.status <= 504)) {
      throw new Error("Server is waking up, retrying...");
    }
    if (contentType.includes("application/json")) {
      const data = await response.json();
      throw new Error(formatApiError(data));
    }

    const text = await response.text();
    if (contentType.includes("text/html") || isHtmlErrorBody(text)) {
      throw new Error("Server is waking up, retrying...");
    }
    throw new Error(formatApiError(text));
  }

  if (contentType.includes("application/json")) {
    return response.json();
  }

  return response.text();
}

export async function listMissions() {
  const identity = getMissionCacheIdentity();
  try {
    const health = await fetchHealthWithRetry();
    if (!health) return missionListCache.identity === identity ? (missionListCache.data || []) : [];
    const response = await apiFetch(`/missions`, {
      headers: getAuthHeaders(),
      credentials: "include",
    });
    if (!response.ok) {
      console.warn(`[API] listMissions returned HTTP ${response.status}`);
      return missionListCache.identity === identity ? (missionListCache.data || []) : [];
    }
    const data = await response.json();
    const rawItems = Array.isArray(data)
      ? data
      : Array.isArray(data?.missions)
      ? data.missions
      : typeof data === "object" && data !== null
      ? Object.values(data.missions || data)
      : [];

    missionCache.clear();
    const normalized = rawItems.map((m) => normalizeMission(m));
    normalized.forEach((m) => {
      if (m && m.id) missionCache.set(m.id, m);
    });
    missionListCache = { identity, data: normalized };
    return normalized;
  } catch (error) {
    console.warn("[API] listMissions network error:", error);
    return missionListCache.identity === identity ? (missionListCache.data || []) : [];
  }
}

export async function createMission({ name, missionType, location, operator }) {
  try {
    const params = new URLSearchParams({
      name,
      mission_type: missionType,
      location: location || "",
      operator: operator || "",
    });

    const response = await apiFetch(`/missions?${params}`, {
      method: "POST",
      headers: getAuthHeaders(),
    });

    if (response.status >= 502 && response.status <= 504) {
      throw new Error("Backend server is waking up or temporarily unavailable. Please try again shortly.");
    }

    const data = await parseResponse(response);
    if (data.success) {
      const mission = normalizeMission(data.mission);
      missionCache.set(mission.id, mission);
      return mission;
    }
    throw new Error(formatApiError(data) || "Failed to create mission");
  } catch (error) {
    console.error("Create mission error:", error);
    if (error instanceof TypeError) {
      throw new Error(
        "Backend is unavailable. Please try again shortly.",
        { cause: error },
      );
    }
    throw new Error(formatApiError(error) || "Failed to create mission", { cause: error });
  }
}

async function fetchMission(missionId, forceRefresh = true) {
  missionId = normalizeMissionId(missionId);
  if (!forceRefresh && missionCache.has(missionId)) {
    const cached = missionCache.get(missionId);
    if (cached && cached.status !== "processing" && cached.canonical_summary) {
      return cached;
    }
  }

  try {
    const requestMission = () => apiFetch(`/missions/${missionId}`, {
      headers: getAuthHeaders(),
      credentials: "include",
    });
    const response = await requestMission();

    if (response.status === 401) {
      await refreshSession();
      const lastLogged = loggedMissionStates.get(missionId);
      if (lastLogged !== "AUTH_REQUIRED") {
        loggedMissionStates.set(missionId, "AUTH_REQUIRED");
        console.warn(`[Mission] Sign-in required to load mission ${missionId}`);
      }
      return {
        id: missionId,
        name: "Sign-in required",
        status: "unavailable",
        error: "AUTH_REQUIRED",
        backendUnavailable: false,
        hasError: true,
      };
    }

    if (response.status === 404) {
      try {
        const stored = JSON.parse(localStorage.getItem("aeromesh_active_jobs") || "{}");
        if (stored && Object.prototype.hasOwnProperty.call(stored, missionId)) {
          delete stored[missionId];
          localStorage.setItem("aeromesh_active_jobs", JSON.stringify(stored));
        }
      } catch {
        /* ignore storage errors */
      }
      const lastLogged = loggedMissionStates.get(missionId);
      if (lastLogged !== "404") {
        loggedMissionStates.set(missionId, "404");
        console.warn(`[Mission] Mission ${missionId} not found on backend`);
      }
      return {
        id: missionId,
        name: `Mission Not Found: ${missionId}`,
        status: "unavailable",
        error: "MISSION_NOT_FOUND",
        backendUnavailable: false,
        hasError: true,
      };
    }

    if (response.status === 403) {
      const lastLogged = loggedMissionStates.get(missionId);
      if (lastLogged !== "403") {
        loggedMissionStates.set(missionId, "403");
        console.warn(`[Mission] Access denied for mission ${missionId} (account/organization isolation)`);
      }
      return {
        id: missionId,
        name: `Access Restricted: ${missionId}`,
        status: "unavailable",
        error: "ACCESS_DENIED",
        backendUnavailable: false,
        hasError: true,
      };
    }

    if (response.status === 429 || (response.status >= 502 && response.status <= 504)) {
      const lastLogged = loggedMissionStates.get(missionId);
      if (lastLogged !== String(response.status)) {
        loggedMissionStates.set(missionId, String(response.status));
        console.warn(`[Mission] Backend temporarily unavailable (HTTP ${response.status}) for mission ${missionId}`);
      }
      const seeded = getSeededMission(missionId);
      if (seeded) {
        return { ...normalizeMission(seeded), backendUnavailable: true };
      }
      return {
        id: missionId,
        name: "Backend Unavailable",
        status: "unavailable",
        error: "BACKEND_UNAVAILABLE",
        backendUnavailable: true,
        hasError: true,
        detail: "Server is waking up, retrying...",
      };
    }

    const data = await parseResponse(response);
    if (data.success) {
      const mission = normalizeMission(data.mission);
      missionCache.set(missionId, mission);
      const lastLogged = loggedMissionStates.get(missionId);
      if (lastLogged !== mission.status) {
        loggedMissionStates.set(missionId, mission.status);
        console.log(`[Mission] Loaded mission ${missionId} from API (status: ${mission.status})`);
      }
      return mission;
    }

    // API returned success: false - treat as error
    const lastLogged = loggedMissionStates.get(missionId);
    if (lastLogged !== "API_ERROR") {
      loggedMissionStates.set(missionId, "API_ERROR");
      console.error(
        `[Mission] API returned success: false for mission ${missionId}`,
      );
    }
    return {
      id: missionId,
      name: `Error Loading Mission: ${missionId}`,
      status: "unavailable",
      error: "API_ERROR",
      backendUnavailable: false,
      hasError: true,
    };
  } catch (error) {
    if (error instanceof TypeError) {
      // Backend is unavailable (network error)
      console.warn(
        `[Mission] Backend unavailable for mission ${missionId} (network error)`,
      );

      // Only fall back to seeded data if missionId exactly matches a seeded mission
      const seeded = getSeededMission(missionId);
      if (seeded) {
        console.warn(
          `[Mission] Using seeded mission ${missionId} due to backend unavailability`,
        );
        return { ...normalizeMission(seeded), backendUnavailable: true };
      }

      // Real mission requested but backend is down
      return {
        id: missionId,
        name: `Backend Unavailable`,
        status: "unavailable",
        error: "BACKEND_UNAVAILABLE",
        backendUnavailable: true,
        hasError: true,
        detail:
          "Backend server is not responding. Please try again shortly.",
      };
    }

    // Other error
    console.error(
      `[Mission] Unexpected error fetching mission ${missionId}:`,
      error,
    );
    return {
      id: missionId,
      name: `Error Loading Mission`,
      status: "unavailable",
      error: "UNKNOWN_ERROR",
      backendUnavailable: false,
      hasError: true,
      detail: error.message,
    };
  }
}

export function getMission(missionId, forceRefresh = true) {
  missionId = normalizeMissionId(missionId);
  if (missionRequestPromises.has(missionId)) {
    return missionRequestPromises.get(missionId);
  }
  const request = fetchMission(missionId, forceRefresh);
  missionRequestPromises.set(missionId, request);
  request.finally(() => {
    if (missionRequestPromises.get(missionId) === request) {
      missionRequestPromises.delete(missionId);
    }
  });
  return request;
}

export async function uploadVideo(missionId, file) {
  missionId = normalizeMissionId(missionId);
  if (file.size > 4 * 1024 * 1024) {
    throw new Error("Files larger than 4 MB must use resumable chunked upload.");
  }
  try {
    console.log(`[Upload] Starting video upload for mission ${missionId}`);
    const formData = new FormData();
    formData.append("file", file);

    const uploadBase = getUploadBase();
    const response = await apiFetch(joinApiUrl(uploadBase, `/missions/${missionId}/upload`), {
      method: "POST",
      headers: getAuthHeaders(),
      body: formData,
    });

    let data;
    try {
      data = await response.json();
    } catch {
      const text = await response.text().catch(() => "");
      throw new Error(text || `Server returned HTTP ${response.status} ${response.statusText}`);
    }

    if (data.success) {
      console.log(
        `[Upload] Video uploaded successfully for mission ${missionId}`,
        { size: data.video?.size_mb, fps: data.video?.fps },
      );
      missionCache.delete(missionId);
      const mission = await getMission(missionId);
      missionCache.set(missionId, mission);
      return data;
    }
    console.error(`[Upload] Upload failed for mission ${missionId}:`, data);
    throw new Error(formatApiError(data) || "Upload failed");
  } catch (error) {
    console.error(`[Upload] Upload error for mission ${missionId}:`, error);
    throw error;
  }
}

function putBlobWithProgress(url, blob, contentType, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url, true);
    if (contentType) {
      xhr.setRequestHeader("Content-Type", contentType);
    }
    const onAbort = () => xhr.abort();
    if (signal) {
      if (signal.aborted) {
        reject(new Error("Upload cancelled by user"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && onProgress) {
        onProgress(event.loaded, event.total);
      }
    };
    xhr.onload = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      if (xhr.status >= 200 && xhr.status < 300) {
        const etag = xhr.getResponseHeader("ETag") || xhr.getResponseHeader("etag") || "";
        resolve({ etag: etag.replace(/^"+|"+$/g, "") });
      } else {
        reject(new Error(`Direct object upload failed with HTTP ${xhr.status}`));
      }
    };
    xhr.onerror = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(new Error("Direct object upload network error (check bucket CORS configuration)"));
    };
    xhr.onabort = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
      reject(new Error("Upload cancelled by user"));
    };
    xhr.send(blob);
  });
}

async function tryDirectPresignedUpload(missionId, file, uploadBase, onProgress, signal) {
  const presignUrl = joinApiUrl(uploadBase, `/missions/${missionId}/upload/presign`);
  let presignRes;
  try {
    presignRes = await apiFetch(presignUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...getAuthHeaders(),
      },
      body: JSON.stringify({
        filename: file.name,
        size_bytes: file.size,
        content_type: file.type || "video/mp4",
      }),
      signal,
    });
  } catch (err) {
    if (signal?.aborted) throw err;
    throw new Error("Could not initialize direct upload (network or API error). Please try again.");
  }

  if (presignRes.status === 413 || presignRes.status === 507 || presignRes.status === 400 || presignRes.status === 403 || presignRes.status === 503) {
    const errPayload = await presignRes.json().catch(() => ({}));
    throw new Error(formatApiError(errPayload) || `Upload rejected (HTTP ${presignRes.status})`);
  }
  if (!presignRes.ok) {
    const errPayload = await presignRes.json().catch(() => ({}));
    throw new Error(formatApiError(errPayload) || `Upload initialization failed (HTTP ${presignRes.status})`);
  }

  const presign = await presignRes.json().catch(() => null);
  if (!presign || presign.mode === "chunked") return null;

  const startTime = Date.now();
  const emitProgress = (uploadedBytes, chunkIndex, totalChunks, retryStatus = "") => {
    const elapsed = Math.max((Date.now() - startTime) / 1000, 0.001);
    if (onProgress) {
      onProgress({
        progress: Math.min(100, Math.round((uploadedBytes / file.size) * 100)),
        uploadedBytes,
        totalBytes: file.size,
        speedMBps: ((uploadedBytes / (1024 * 1024)) / elapsed).toFixed(2),
        chunkIndex,
        totalChunks,
        retryStatus,
      });
    }
  };

  if (presign.mode === "single_put") {
    try {
      for (let retry = 0; retry < 3; retry += 1) {
        try {
          await putBlobWithProgress(
            presign.upload_url,
            file,
            presign.content_type || file.type || "video/mp4",
            (loaded) => emitProgress(loaded, 1, 1, retry > 0 ? `Retrying upload (${retry + 1}/3)...` : ""),
            signal,
          );
          break;
        } catch (err) {
          if (signal?.aborted || retry === 2) throw err;
          await wait(1000 * (2 ** retry));
        }
      }
      const completeRes = await apiFetch(joinApiUrl(uploadBase, `/missions/${missionId}/upload/complete`), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({
          storage_key: presign.storage_key,
          filename: file.name,
          content_type: presign.content_type || file.type || "video/mp4",
        }),
        signal,
      });
      const completeData = await parseResponse(completeRes);
      missionCache.delete(missionId);
      await getMission(missionId);
      return { ...completeData, status: "upload_complete" };
    } catch (err) {
      await apiFetch(joinApiUrl(uploadBase, `/missions/${missionId}/upload/abort`), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({
          storage_key: presign.storage_key,
          reason: err?.message || "Direct upload failed",
        }),
      }).catch(() => {});
      throw err;
    }
  }

  if (presign.mode === "multipart") {
    const parts = presign.parts || [];
    const partSize = Number(presign.part_size || 16 * 1024 * 1024);
    const completedParts = [];
    let uploadedBase = 0;

    try {
      for (let idx = 0; idx < parts.length; idx += 1) {
        const part = parts[idx];
        const start = (part.part_number - 1) * partSize;
        const end = Math.min(file.size, start + partSize);
        const slice = file.slice(start, end);

        let partResult = null;
        for (let retry = 0; retry < 3; retry += 1) {
          try {
            partResult = await putBlobWithProgress(
              part.upload_url,
              slice,
              null,
              (loaded) => emitProgress(uploadedBase + loaded, idx + 1, parts.length, retry > 0 ? `Retrying part ${idx + 1}...` : ""),
              signal,
            );
            break;
          } catch (err) {
            if (signal?.aborted || retry === 2) throw err;
            await wait(1000 * (2 ** retry));
          }
        }
        if (!partResult?.etag) {
          throw new Error("Object storage did not expose ETag header (check bucket CORS ExposeHeaders).");
        }
        uploadedBase += end - start;
        completedParts.push({ part_number: part.part_number, etag: partResult.etag });
        emitProgress(uploadedBase, idx + 1, parts.length);
      }

      const completeRes = await apiFetch(joinApiUrl(uploadBase, `/missions/${missionId}/upload/complete`), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({
          storage_key: presign.storage_key,
          upload_id: presign.upload_id,
          parts: completedParts,
          filename: file.name,
          content_type: presign.content_type || file.type || "video/mp4",
        }),
        signal,
      });
      const completeData = await parseResponse(completeRes);
      missionCache.delete(missionId);
      await getMission(missionId);
      return { ...completeData, status: "upload_complete" };
    } catch (err) {
      await apiFetch(joinApiUrl(uploadBase, `/missions/${missionId}/upload/abort`), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...getAuthHeaders() },
        body: JSON.stringify({
          storage_key: presign.storage_key,
          upload_id: presign.upload_id,
          reason: err?.message || "Multipart upload failed or was aborted",
        }),
      }).catch(() => {});
      throw err;
    }
  }
  return null;
}

export async function uploadVideoChunk(missionId, file, onProgress, signal, options = {}) {
  missionId = normalizeMissionId(missionId);
  if (!file.size) throw new Error("The selected video file is empty.");
  const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB chunks
  const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
  const uploadId = options.uploadId || `upl_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
  const uploadBase = getUploadBase();
  const directResult = await tryDirectPresignedUpload(missionId, file, uploadBase, onProgress, signal);
  if (directResult) return directResult;
  const startTime = Date.now();
  const receivedResponse = await apiFetch(
    joinApiUrl(uploadBase, `/missions/${missionId}/upload-status?upload_id=${encodeURIComponent(uploadId)}&total_chunks=${totalChunks}`),
    { headers: getAuthHeaders(), signal },
  );
  const uploadState = await receivedResponse.json();
  if (!receivedResponse.ok) {
    throw new Error(formatApiError(uploadState) || "Unable to resume the video upload.");
  }
  if (uploadState.complete && uploadState.result) {
    return { ...uploadState.result, uploadId };
  }
  const received = new Set(uploadState.received_chunks || []);
  let uploadedBytes = 0;
  const progress = (retryStatus = "") => {
    const elapsed = Math.max((Date.now() - startTime) / 1000, 0.001);
    if (onProgress) {
      onProgress({
        progress: Math.round((uploadedBytes / file.size) * 100),
        uploadedBytes,
        totalBytes: file.size,
        speedMBps: ((uploadedBytes / (1024 * 1024)) / elapsed).toFixed(2),
        chunkIndex: received.size,
        totalChunks,
        retryStatus,
      });
    }
  };

  const waitForBackendHealth = async () => {
    const healthUrl = joinApiUrl(uploadBase, "/health");
    for (let attempt = 0; attempt < 6; attempt++) {
      if (signal?.aborted) throw new Error("Upload cancelled by user");
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        await wait(MIN_HEALTH_INTERVAL_MS);
        continue;
      }
      let extraDelay = 0;
      try {
        const health = await apiFetch(healthUrl, { headers: getAuthHeaders(), signal });
        if (health.ok) return;
        extraDelay = parseRetryAfterMs(health);
      } catch (error) {
        if (signal?.aborted) throw error;
      }
      const backoff = Math.max(MIN_HEALTH_INTERVAL_MS, Math.min(15_000 * (2 ** attempt), 60_000), extraDelay);
      const jitter = 0.8 + Math.random() * 0.4;
      await wait(Math.round(backoff * jitter));
    }
    throw new Error("The upload server is restarting. Please retry in a moment.");
  };

  for (let i = 0; i < totalChunks; i++) {
    if (signal?.aborted) {
      throw new Error("Upload cancelled by user");
    }

    const start = i * CHUNK_SIZE;
    const end = Math.min(file.size, start + CHUNK_SIZE);
    if (received.has(i) && !(i === totalChunks - 1 && received.size === totalChunks)) {
      uploadedBytes += end - start;
      progress();
      continue;
    }
    const chunkBlob = file.slice(start, end);

    const formData = new FormData();
    formData.append("chunk", chunkBlob, file.name);

    const url = joinApiUrl(uploadBase, `/missions/${missionId}/upload/chunk?chunk_index=${i}&total_chunks=${totalChunks}&upload_id=${uploadId}&filename=${encodeURIComponent(file.name)}`);
    let data;
    for (let retry = 0; retry <= 6; retry++) {
      try {
        const response = await apiFetch(url, {
          method: "POST",
          headers: getAuthHeaders(),
          body: formData,
          signal,
        });
        const body = await response.text();
        try {
          data = JSON.parse(body);
        } catch {
          data = { detail: body || `HTTP ${response.status} ${response.statusText}` };
        }
        if (!response.ok || !data.success) {
          const error = new Error(formatApiError(data) || `Chunk ${i + 1} upload failed (HTTP ${response.status}).`);
          error.status = response.status;
          throw error;
        }
        break;
      } catch (error) {
        if (signal?.aborted || retry === 6) {
          throw new Error(`Chunk ${i + 1} failed after ${retry} retries: ${error.message}`);
        }
        const retryNumber = retry + 1;
        progress(`Retry ${retryNumber}/6 for chunk ${i + 1}`);
        if ([502, 503, 504].includes(error.status)) {
          await waitForBackendHealth();
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * (2 ** retry), 30000)));
      }
    }
    received.add(i);
    uploadedBytes += end - start;
    progress();
    if (data.status === "upload_complete") {
      missionCache.delete(missionId);
      return { ...data, uploadId };
    }
  }
  throw new Error("Upload ended without a completion response. Retry to resume the remaining chunks.");
}

export async function deleteMission(missionId) {
  missionId = normalizeMissionId(missionId);
  const response = await apiFetch(`/missions/${missionId}`, {
    method: "DELETE",
    headers: getAuthHeaders(),
  });
  const data = await response.json();
  if (!response.ok || !data.success) {
    throw new Error(formatApiError(data) || "Failed to delete mission");
  }
  missionCache.delete(missionId);
  return data;
}

export async function compareMissions(baseId, targetId) {
  const response = await apiFetch(`/missions/compare?base_id=${baseId}&target_id=${targetId}`, {
    headers: getAuthHeaders(),
  });
  const data = await response.json();
  if (!response.ok || !data.success) {
    throw new Error(formatApiError(data) || "Failed to compare missions");
  }
  return data;
}

export async function pauseMission(missionId) {
  const response = await apiFetch(`/missions/${missionId}/pause`, {
    method: "POST",
    headers: getAuthHeaders(),
  });
  return response.json();
}

export async function resumeMission(missionId) {
  const response = await apiFetch(`/missions/${missionId}/resume`, {
    method: "POST",
    headers: getAuthHeaders(),
  });
  return response.json();
}

export async function cancelMission(missionId) {
  const response = await apiFetch(`/missions/${missionId}/cancel`, {
    method: "POST",
    headers: getAuthHeaders(),
  });
  return response.json();
}

export async function retryMission(missionId) {
  const response = await apiFetch(`/missions/${missionId}/retry`, {
    method: "POST",
    headers: getAuthHeaders(),
  });
  return response.json();
}

export async function createShareLink(missionId, days = 7) {
  const response = await apiFetch(`/missions/${missionId}/share?days=${days}`, {
    method: "POST",
    headers: getAuthHeaders(),
  });
  return response.json();
}

export async function getProcessingStatus(missionId) {
  missionId = normalizeMissionId(missionId);
  try {
    const response = await apiFetch(
      `/missions/${missionId}/processing-status`,
      {
        headers: getAuthHeaders(),
      },
    );
    if (!response.ok) {
      throw new Error(`Failed to fetch status: ${response.status}`);
    }
    const data = await response.json();
    return data;
  } catch (err) {
    console.warn(`[ProcessStatus] Error fetching status for ${missionId}:`, err);
    return null;
  }
}

export async function processVideo(
  missionId,
  optionsOrFrameSampling = 2,
  ...rest
) {
  missionId = normalizeMissionId(missionId);
  try {
    let options = {};
    if (typeof optionsOrFrameSampling === "object" && optionsOrFrameSampling !== null) {
      options = optionsOrFrameSampling;
    } else {
      options = {
        frameSampling: optionsOrFrameSampling,
        inferenceResolution: rest[0],
        detectionConfidence: rest[1],
        reconstructionQuality: rest[2],
        sceneProfile: rest[3],
      };
    }

    const payload = {
      frame_sampling:
        typeof options.frameSampling === "number"
          ? options.frameSampling
          : (typeof options.frame_sampling === "number" ? options.frame_sampling : 2.0),
      inference_resolution:
        Number(options.inferenceResolution || options.inference_resolution) || 640,
      detection_confidence:
        typeof options.detectionConfidence === "number"
          ? options.detectionConfidence
          : (typeof options.detection_confidence === "number" ? options.detection_confidence : 0.35),
      reconstruction_quality:
        String(options.reconstructionQuality || options.reconstruction_quality || "medium").toLowerCase(),
      scene_profile:
        String(options.sceneProfile || options.scene_profile || "road").toLowerCase(),
    };

    console.log(`[Process] Starting pipeline processing for mission ${missionId}`, payload);

    const response = await apiFetch(
      `/missions/${missionId}/process`,
      {
        method: "POST",
        headers: {
          ...getAuthHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      },
    );

    let data;
    const contentType = response.headers.get("content-type") || "";
    if (contentType.includes("application/json")) {
      data = await response.json();
    } else {
      const text = await response.text();
      data = { message: text };
    }

    if (!response.ok) {
      const errorMsg = formatApiError(data);
      console.error(
        `[Process] Processing failed for mission ${missionId} (HTTP ${response.status}):`,
        errorMsg,
      );
      throw new Error(errorMsg);
    }

    // Handle special error states from backend
    if (data.status === "UNAVAILABLE" || data.status === "FAILED") {
      const errorMsg = formatApiError(data);
      console.error(
        `[Process] Video/pipeline unavailable for mission ${missionId}:`,
        errorMsg,
      );
      throw new Error(errorMsg);
    }

    if (data.success) {
      console.log(`[Process] Pipeline initiated for mission ${missionId}:`, data);
      missionCache.delete(missionId);

      // Persist active job in localStorage for resume-after-reload capability
      try {
        const stored = JSON.parse(localStorage.getItem("aeromesh_active_jobs") || "{}");
        stored[missionId] = {
          jobId: data.job_id || data.job?.id,
          missionId,
          startedAt: new Date().toISOString(),
          status: data.status || data.job?.status || "PROCESSING",
        };
        localStorage.setItem("aeromesh_active_jobs", JSON.stringify(stored));
      } catch (storageErr) {
        console.warn("[Process] LocalStorage persistence error:", storageErr);
      }

      return data;
    }

    const finalError = formatApiError(data) || "Processing failed";
    console.error(
      `[Process] Processing failed for mission ${missionId}:`,
      finalError,
    );
    throw new Error(finalError);
  } catch (error) {
    console.error(
      `[Process] Processing error for mission ${missionId}:`,
      error,
    );
    throw error;
  }
}

export async function rerunDetection(missionId, options = {}) {
  try {
    const payload = {
      frame_sampling: options.frameSampling ?? options.frame_sampling ?? 2.0,
      inference_resolution: options.inferenceResolution ?? options.inference_resolution ?? 640,
      detection_confidence: options.detectionConfidence ?? options.detection_confidence ?? 0.35,
      scene_profile: options.sceneProfile ?? options.scene_profile,
      tile_inference: options.tileInference ?? options.tile_inference ?? true,
    };
    const response = await apiFetch(`/missions/${missionId}/rerun-detection`, {
      method: "POST",
      headers: {
        ...getAuthHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(formatApiError(data) || `HTTP ${response.status}`);
    }
    return data;
  } catch (error) {
    console.error(`[rerunDetection] Error for mission ${missionId}:`, error);
    throw error;
  }
}


export async function generateReconstruction(missionId) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/reconstruct`,
      {
        method: "POST",
        headers: getAuthHeaders(),
      },
    );

    const data = await response.json();
    if (data.success) {
      missionCache.delete(missionId);
      const mission = await getMission(missionId);
      missionCache.set(missionId, mission);
      return data.reconstruction;
    }
    throw new Error(formatApiError(data) || "Reconstruction failed");
  } catch (error) {
    console.error("Reconstruction error:", error);
    throw error;
  }
}

export async function generateReport(missionId) {
  try {
    const response = await apiFetch(`/missions/${missionId}/report`, {
      headers: getAuthHeaders(),
    });
    const data = await response.json();
    if (data.success) {
      return data.report;
    }
    throw new Error(formatApiError(data) || "Report generation failed");
  } catch (error) {
    console.error("Report error:", error);
    throw error;
  }
}

export function getReportPdfUrl(missionId) {
  return apiUrl(`/missions/${missionId}/report/pdf`);
}

export async function downloadReportPdf(missionId) {
  try {
    const url = `/missions/${missionId}/report/pdf`;
    const headers = getAuthHeaders();
    const response = await apiFetch(url, {
      method: "GET",
      headers,
    });

    if (!response.ok) {
      let errorDetail = `HTTP ${response.status}`;
      try {
        const errJson = await response.json();
        if (errJson.detail) {
          errorDetail =
            typeof errJson.detail === "string"
              ? errJson.detail
              : JSON.stringify(errJson.detail);
        }
      } catch {
        // Not JSON
      }
      throw new Error(`PDF download failed (${errorDetail})`);
    }

    const blob = await response.blob();
    const blobUrl = window.URL.createObjectURL(blob);
    const filename = `aeromesh_${missionId}_report.pdf`;

    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);

    setTimeout(() => {
      window.URL.revokeObjectURL(blobUrl);
    }, 1000);

    return { success: true, filename };
  } catch (error) {
    console.error("downloadReportPdf error:", error);
    throw error;
  }
}

export function getExportCsvUrl(missionId) {
  return apiUrl(`/missions/${missionId}/export/csv`);
}

export function getExportJsonUrl(missionId) {
  return apiUrl(`/missions/${missionId}/export/json`);
}

export function getExportGeoJsonUrl(missionId) {
  return apiUrl(`/missions/${missionId}/export/geojson`);
}

export function getExportPackageUrl(missionId) {
  return apiUrl(`/missions/${missionId}/export/package`);
}

export async function fetchGeoJsonStatus(missionId) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/export/geojson`,
    );
    return await safeJsonParse(response);
  } catch (error) {
    console.error("GeoJSON status error:", error);
    return { available: false, reason: "GeoJSON query failed" };
  }
}

export function clearCache() {
  missionCache.clear();
}

export function getCachedMissions() {
  return Array.from(missionCache.values());
}

export async function fetchCalibrations(missionId) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/calibrations`,
      {
        headers: getAuthHeaders(),
      },
    );
    if (!response.ok) {
      console.warn(`[API] fetchCalibrations returned HTTP ${response.status}`);
      return { success: false, scale_status: "RELATIVE_SCALE", calibrations: [] };
    }
    const text = await response.text();
    if (!text) return { success: false, scale_status: "RELATIVE_SCALE", calibrations: [] };
    return JSON.parse(text);
  } catch (error) {
    console.error("fetchCalibrations error:", error);
    return { success: false, scale_status: "RELATIVE_SCALE", calibrations: [] };
  }
}

export async function calibrateReferenceDistance(missionId, payload) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/calibrations/reference-distance`,
      {
        method: "POST",
        headers: getAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      },
    );
    return await safeJsonParse(response);
  } catch (error) {
    console.error("calibrateReferenceDistance error:", error);
    throw error;
  }
}

export async function deactivateCalibrations(missionId) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/calibrations/deactivate`,
      {
        method: "POST",
        headers: getAuthHeaders(),
      },
    );
    return await safeJsonParse(response);
  } catch (error) {
    console.error("deactivateCalibrations error:", error);
    throw error;
  }
}

export async function measureDistance3D(missionId, payload) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/measurements/distance`,
      {
        method: "POST",
        headers: getAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      },
    );
    return await safeJsonParse(response);
  } catch (error) {
    console.error("measureDistance3D error:", error);
    throw error;
  }
}

export async function measurePolygon3D(missionId, payload) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/measurements/polygon`,
      {
        method: "POST",
        headers: getAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      },
    );
    return await safeJsonParse(response);
  } catch (error) {
    console.error("measurePolygon3D error:", error);
    throw error;
  }
}

export async function measureElevation3D(missionId, payload) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/measurements/elevation`,
      {
        method: "POST",
        headers: getAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      },
    );
    return await safeJsonParse(response);
  } catch (error) {
    console.error("measureElevation3D error:", error);
    throw error;
  }
}

export async function measureObject3D(missionId, objectId, payload = {}) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/measurements/object/${objectId}`,
      {
        method: "POST",
        headers: getAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      },
    );
    return await safeJsonParse(response);
  } catch (error) {
    console.error("measureObject3D error:", error);
    throw error;
  }
}

export async function measureVolume3D(missionId, payload = {}) {
  try {
    const response = await apiFetch(
      `/missions/${missionId}/measurements/volume`,
      {
        method: "POST",
        headers: getAuthHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(payload),
      },
    );
    return await safeJsonParse(response);
  } catch (error) {
    console.error("measureVolume3D error:", error);
    throw error;
  }
}

export async function fetchSemanticScene(missionId) {
  if (!missionId) return { success: false, semantic_scene: null };
  try {
    const response = await apiFetch(
      `/missions/${missionId}/semantic-scene?_t=${Date.now()}`,
      {
        headers: getAuthHeaders(),
        cache: "no-store",
      },
    );
    if (!response.ok) return { success: false, semantic_scene: null };
    return await safeJsonParse(response);
  } catch (error) {
    console.warn("[API] fetchSemanticScene fallback:", error);
    return { success: false, semantic_scene: null };
  }
}

export async function fetchObjects3D(missionId) {
  if (!missionId) return { success: false, objects: [] };
  try {
    const response = await apiFetch(
      `/missions/${missionId}/objects-3d?_t=${Date.now()}`,
      {
        headers: getAuthHeaders(),
        cache: "no-store",
      },
    );
    if (!response.ok) return { success: false, objects: [] };
    return await safeJsonParse(response);
  } catch (error) {
    console.warn("[API] fetchObjects3D fallback:", error);
    return { success: false, objects: [] };
  }
}

export async function fetchObjectEvidence(missionId, objectId) {
  if (!missionId || !objectId) return { success: false, error: "Missing missionId or objectId" };
  try {
    const response = await apiFetch(
      `/missions/${missionId}/objects/${objectId}/evidence?_t=${Date.now()}`,
      {
        headers: getAuthHeaders(),
        cache: "no-store",
      },
    );
    if (!response.ok) return { success: false, error: `HTTP ${response.status}` };
    return await safeJsonParse(response);
  } catch (error) {
    console.warn("[API] fetchObjectEvidence fallback:", error);
    return { success: false, error: error.message };
  }
}

export async function fetchReconstruction(missionId) {
  if (!missionId) return { success: false, reconstruction: null };
  try {
    const response = await apiFetch(
      `/missions/${missionId}/reconstruction?_t=${Date.now()}`,
      {
        headers: getAuthHeaders(),
        cache: "no-store",
      },
    );
    if (!response.ok) return { success: false, reconstruction: null };
    const data = await response.json();
    return data;
  } catch (error) {
    console.warn("[API] fetchReconstruction fallback:", error);
    return { success: false, reconstruction: null };
  }
}

// ============================================================
// AUTHENTICATION & SECURITY HELPERS (PHASE 10)
// ============================================================

export function getAuthToken() {
  return localStorage.getItem("aeromesh_auth_token");
}

export function setAuthToken(token) {
  if (token) {
    localStorage.setItem("aeromesh_auth_token", token);
  } else {
    localStorage.removeItem("aeromesh_auth_token");
  }
}

export function clearAuthToken() {
  localStorage.removeItem("aeromesh_auth_token");
  localStorage.removeItem("aeromesh_current_user");
  clearRememberedMissionIds();
  missionCache.clear();
  missionRequestPromises.clear();
  missionListCache = { identity: null, data: null };
  healthySince = 0;
  lastHealthPayload = null;
}

export function clearRememberedMissionIds() {
  const missionIdKeys = [
    "aeromesh_active_mission_id",
    "aeromesh_mission_id",
    "aeromesh_last_mission_id",
  ];
  for (const storage of [localStorage, globalThis.sessionStorage].filter(Boolean)) {
    for (const key of missionIdKeys) storage.removeItem(key);
  }
}

export function getStoredUser() {
  try {
    const item = localStorage.getItem("aeromesh_current_user");
    return item ? JSON.parse(item) : null;
  } catch {
    return null;
  }
}

export function setStoredUser(user) {
  missionListCache = { identity: null, data: null };
  if (user) {
    localStorage.setItem("aeromesh_current_user", JSON.stringify(user));
  } else {
    localStorage.removeItem("aeromesh_current_user");
  }
}

export function getAuthHeaders(customHeaders = {}) {
  const headers = {
    "ngrok-skip-browser-warning": "true",
    ...customHeaders,
  };
  const token = getAuthToken();
  if (token) {
    headers["Authorization"] = `Bearer ${token}`;
  }
  return headers;
}

export async function registerUser(optionsOrEmail, maybePassword, maybeFullName = "") {
  try {
    const payload = typeof optionsOrEmail === "object" && optionsOrEmail !== null
      ? optionsOrEmail
      : {
          email: optionsOrEmail,
          password: maybePassword,
          full_name: maybeFullName,
          portal_type: "INDIVIDUAL",
        };

    const response = await apiFetch(`/auth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(payload),
    });
    const data = await response.json();
    if (response.ok && data.access_token) {
      setAuthToken(data.access_token);
      setStoredUser(data.user);
      return { success: true, user: data.user, token: data.access_token };
    }
    return { success: false, error: data.detail || "Registration failed" };
  } catch (error) {
    console.error("registerUser error:", error);
    return { success: false, error: error.message };
  }
}

export async function loginUser(email, password, portalType = null, mfaCode = null) {
  try {
    const response = await apiFetch(`/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({
        email,
        password,
        portal_type: portalType,
        mfa_code: mfaCode,
      }),
    });
    const data = await response.json();
    if (response.ok) {
      if (data.mfa_required) {
        return {
          success: false,
          mfa_required: true,
          email: data.email,
          message: data.message,
        };
      }
      if (data.access_token) {
        setAuthToken(data.access_token);
        setStoredUser(data.user);
        return { success: true, user: data.user, token: data.access_token };
      }
    }
    return { success: false, error: data.detail || "Authentication failed" };
  } catch (error) {
    console.error("loginUser error:", error);
    return { success: false, error: error.message };
  }
}

export async function loginGuest() {
  try {
    clearRememberedMissionIds();
    missionCache.clear();
    missionRequestPromises.clear();
    missionListCache = { identity: null, data: null };
    const response = await apiFetch(`/auth/guest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
    });
    const data = await response.json();
    if (response.ok && data.access_token) {
      setAuthToken(data.access_token);
      setStoredUser(data.user);
      return { success: true, user: data.user, token: data.access_token };
    }
    return { success: false, error: data.detail || "Guest session initialization failed" };
  } catch (error) {
    console.error("loginGuest error:", error);
    return { success: false, error: error.message };
  }
}

export async function refreshSession() {
  try {
    const response = await apiFetch(`/auth/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
    });
    const data = await response.json();
    if (response.ok && data.access_token) {
      setAuthToken(data.access_token);
      setStoredUser(data.user);
      return { success: true, user: data.user, token: data.access_token };
    }
    return { success: false };
  } catch {
    return { success: false };
  }
}

export async function logoutUser() {
  try {
    await apiFetch(`/auth/logout`, {
      method: "POST",
      credentials: "include",
    });
  } catch (err) {
    console.warn("logoutUser network error:", err);
  } finally {
    clearAuthToken();
  }
}

export async function inviteTeamMember(inviteData) {
  try {
    const response = await apiFetch(`/auth/invite`, {
      method: "POST",
      headers: getAuthHeaders({ "Content-Type": "application/json" }),
      credentials: "include",
      body: JSON.stringify(inviteData),
    });
    const data = await response.json();
    if (response.ok && data.success) {
      return { success: true, data };
    }
    return { success: false, error: data.detail || "Team invite failed" };
  } catch (error) {
    console.error("inviteTeamMember error:", error);
    return { success: false, error: error.message };
  }
}

export async function fetchAuditLog() {
  try {
    const response = await apiFetch(`/auth/audit-log`, {
      headers: getAuthHeaders(),
      credentials: "include",
    });
    const data = await response.json();
    return data.events || [];
  } catch (error) {
    console.error("fetchAuditLog error:", error);
    return [];
  }
}

export async function fetchCurrentUser() {
  const token = getAuthToken();
  if (!token) return null;
  try {
    const response = await apiFetch(`/auth/me`, {
      headers: getAuthHeaders(),
      credentials: "include",
    });
    if (!response.ok) {
      clearAuthToken();
      return null;
    }
    const data = await response.json();
    if (data.user) {
      setStoredUser(data.user);
      return data.user;
    }
    return null;
  } catch (error) {
    console.error("fetchCurrentUser error:", error);
    return null;
  }
}

export async function fetchDemoUsers() {
  try {
    const response = await apiFetch(`/auth/demo-users`);
    const data = await response.json();
    return data.users || [];
  } catch (error) {
    console.error("fetchDemoUsers error:", error);
    return [];
  }
}

export async function getComputeDevice() {
  try {
    const response = await apiFetch(`/system/compute-device`, {
      headers: getAuthHeaders(),
    });
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.device) {
        return data.device;
      }
    }
  } catch (error) {
    console.warn("[ComputeDevice] Error fetching compute device info:", error);
  }
  return {
    execution_device: "cpu",
    cuda_available: false,
    device_name: "Intel(R) UHD Graphics",
    vram_mb: 0,
    compute_path: "CPU inference — Intel(R) UHD Graphics detected, no CUDA device",
    compute_budget: "Host RAM & CPU (0 MB VRAM)",
    budget_detail: "PyCOLMAP + YOLO11 (CPU multi-threading)",
  };
}

export async function estimatePipelineEtaApi(params = {}) {
  try {
    const response = await apiFetch(`/system/estimate-eta`, {
      method: "POST",
      headers: {
        ...getAuthHeaders(),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        size_bytes: params.sizeBytes || params.size_bytes || 0,
        duration_seconds: params.durationSeconds || params.duration_seconds || 10,
        width: params.width || 1920,
        height: params.height || 1080,
        fps: params.fps || 30.0,
        frame_sampling: params.frameSampling || params.frame_sampling || 2.0,
      }),
    });
    if (response.ok) {
      const data = await response.json();
      if (data.success && data.eta) {
        return data.eta;
      }
      return data;
    }
  } catch (error) {
    console.warn("[ETA] Error fetching dynamic ETA from backend:", error);
  }
  return null;
}



export async function fetchMissionMarkings(missionId) {
  if (!missionId) return [];
  try {
    const res = await apiFetch(`/missions/${missionId}/markings`, {
      headers: getAuthHeaders(),
    });
    if (res.ok) {
      const data = await res.json();
      return data.markings || [];
    }
  } catch (err) {
    console.warn('[API] Error fetching markings:', err);
  }
  return [];
}

export async function createMissionMarking(missionId, markingData) {
  if (!missionId) return null;
  try {
    const res = await apiFetch(`/missions/${missionId}/markings`, {
      method: 'POST',
      headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(markingData),
    });
    if (res.ok) {
      const data = await res.json();
      return data.marking;
    }
  } catch (err) {
    console.warn('[API] Error creating marking:', err);
  }
  return null;
}

export async function deleteMissionMarking(missionId, markingId) {
  if (!missionId || !markingId) return false;
  try {
    const res = await apiFetch(`/missions/${missionId}/markings/${markingId}`, {
      method: 'DELETE',
      headers: getAuthHeaders(),
    });
    return res.ok;
  } catch (err) {
    console.warn('[API] Error deleting marking:', err);
    return false;
  }
}

export async function fetchMissionKeyframes(missionId) {
  if (!missionId) return [];
  try {
    const res = await apiFetch(`/missions/${missionId}/keyframes`, {
      headers: getAuthHeaders(),
    });
    if (res.ok) {
      const data = await res.json();
      return data.frames || [];
    }
  } catch (err) {
    console.warn('[API] Error fetching keyframes:', err);
  }
  return [];
}
