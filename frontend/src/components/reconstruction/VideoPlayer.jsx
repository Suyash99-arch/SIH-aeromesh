import { useEffect, useRef, useState, useMemo, useCallback } from "react";
import { resolveAssetUrl, resolveMediaUrl, fetchArtifactsStatus, uploadVideoChunk, uploadVideo, getMission, getUploadConfig } from "../../api/missions.js";
import Icon from "../ui/Icon";
import { useUI } from "../../context/UIContext";
import { computeRenderedVideoRect, mapBboxToRenderedRect } from "../../utils/videoGeometry.js";
import ObjectDetailCard from "../analysis/ObjectDetailCard.jsx";

export default function VideoPlayer({
  mission,
  frame,
  setFrame,
  playing,
  setPlaying,
  speed,
  detections: propDetections,
  semanticObjects: propSemanticObjects,
  selectedObjectId = null,
  onSelectObject = null,
  onShowIn3D = null,
}) {
  const { t } = useUI();
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const fileInputRef = useRef(null);
  const replaceFileInputRef = useRef(null);
  const uploadIdRef = useRef(null);

  // True while the user (or program) is actively dragging/seeking
  const userSeekingRef = useRef(false);
  // Prevent the frame→time effect from firing during timeupdate-driven frame updates
  const timeUpdateActiveRef = useRef(false);

  const missionUploading = ["uploading", "uploading_video", "video_uploading"].includes(String(mission?.status || "").toLowerCase());
  const videoAvailable = mission?.video?.uploaded === true || (mission?.video?.uploaded !== false && Boolean(
    mission?.video?.size_bytes > 0 || mission?.video?.size_mb > 0 || mission?.video_path
  ));
  // Do not synthesize endpoint URLs until the mission confirms an uploaded video.
  const proxyUrl = videoAvailable ? (
    mission?.assets?.video_proxy ||
    mission?.video?.proxy_url ||
    (mission?.id ? `/api/v1/missions/${mission.id}/video/proxy` : "")) : "";

  const canonicalDirectEndpoint = mission?.id ? `/api/v1/missions/${mission.id}/video` : "";
  const directUrl = videoAvailable ? (
    (mission?.assets?.video && !mission?.assets?.video.includes("127.0.0.1") && !mission?.assets?.video.includes("storage/missions"))
      ? mission.assets.video
      : (canonicalDirectEndpoint || mission?.assets?.video || mission?.video?.original_url || mission?.video?.url || "")
  ) : "";

  // Fallback state tracking: 0 = try proxy, 1 = try direct original, 2 = all failed
  const [attemptIndex, setAttemptIndex] = useState(0);
  // Retained for the post-upload player URL override; it is ignored until the
  // backend confirms that this mission has an uploaded video.
  const [customOverrideUrl, setCustomOverrideUrl] = useState(null);

  // Re-upload state
  const [selectedFile, setSelectedFile] = useState(null);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadStatusMsg, setUploadStatusMsg] = useState("");
  const [uploadError, setUploadError] = useState("");
  const [isDragging, setIsDragging] = useState(false);
  const [showReplaceModal, setShowReplaceModal] = useState(false);

  // Video playback states
  const [failed, setFailed] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [buffering, setBuffering] = useState(false);
  const [ended, setEnded] = useState(false);
  const [duration, setDuration] = useState(0);
  const [retryCount, setRetryCount] = useState(0);

  // Interactive selection and entry/exit states (Section B2-B3, C4)
  const [internalSelectedId, setInternalSelectedId] = useState(null);
  const [hoveredId, setHoveredId] = useState(null);
  const [entryExitData, setEntryExitData] = useState(null);
  const renderedBoxesRef = useRef([]);

  const activeSelectedId = selectedObjectId || internalSelectedId;

  useEffect(() => {
    let active = true;
    if (!mission?.id) return;
    fetch(resolveAssetUrl(`/api/v1/missions/${mission.id}/entry-exit`))
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (active && data?.data) {
          setEntryExitData(data.data);
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [mission?.id]);

  // Compute active candidate URL based on attempt index
  const activeCandidateUrl = useMemo(() => {
    let base = "";
    if (attemptIndex === 0) base = (videoAvailable && customOverrideUrl) || proxyUrl || directUrl;
    else if (attemptIndex === 1) base = directUrl;
    if (!base) return "";
    if (retryCount > 0) {
      const sep = base.includes("?") ? "&" : "?";
      return `${base}${sep}_r=${retryCount}`;
    }
    return base;
  }, [attemptIndex, customOverrideUrl, videoAvailable, proxyUrl, directUrl, retryCount]);

  const videoSrc = useMemo(() => {
    return activeCandidateUrl ? resolveMediaUrl(activeCandidateUrl) : "";
  }, [activeCandidateUrl]);

  const [wakingServer, setWakingServer] = useState(false);

  // Reset states on mission change
  useEffect(() => {
    setAttemptIndex(0);
    setRetryCount(0);
    setCustomOverrideUrl(null);
    setFailed(false);
    setWakingServer(false);
    setErrorMessage("");
    setSelectedFile(null);
    setIsUploading(false);
    setUploadProgress(0);
    setUploadError("");
  }, [mission?.id]);

  useEffect(() => {
    if (videoSrc) {
      setLoading(true);
      setFailed(false);
      setErrorMessage("");
      setEnded(false);
    } else {
      setLoading(false);
      setFailed(true);
    }
  }, [videoSrc]);

  // Watchdog guard: retry during Render cold start (30-50s) before failing
  useEffect(() => {
    if (!videoSrc || failed) return;
    const timer = setTimeout(() => {
      if (loading && duration === 0) {
        if (retryCount < 3) {
          setWakingServer(true);
          setRetryCount((c) => c + 1);
        } else if (attemptIndex === 0 && directUrl && directUrl !== proxyUrl) {
          console.warn("[VideoPlayer] Stream load watchdog triggered for proxy; falling back to direct video.");
          setWakingServer(false);
          setAttemptIndex(1);
        } else {
          setWakingServer(false);
          setLoading(false);
          setFailed(true);
          setErrorMessage("Flight video stream timed out or is not playable by your browser. Please retry or re-upload.");
        }
      }
    }, 12000);
    return () => clearTimeout(timer);
  }, [videoSrc, loading, duration, attemptIndex, directUrl, proxyUrl, failed, retryCount]);

  // ------------------------------------------------------------------
  // Video Error & Automatic Fallback Handler
  // ------------------------------------------------------------------
  const handleVideoError = () => {
    setPlaying(false);

    if (retryCount < 3) {
      setWakingServer(true);
      setTimeout(() => {
        setRetryCount((c) => c + 1);
      }, 5000);
      return;
    }

    setWakingServer(false);
    setLoading(false);
    if (attemptIndex === 0 && directUrl && directUrl !== proxyUrl) {
      console.warn(`[VideoPlayer] Proxy stream failed for mission ${mission?.id}. Falling back to direct video URL.`);
      setAttemptIndex(1);
    } else {
      setFailed(true);
      setErrorMessage("Flight video stream asset could not be loaded or is offline.");
    }
  };

  // ------------------------------------------------------------------
  // Video Upload Handlers
  // ------------------------------------------------------------------
  const handleFileSelect = async (file, autoStart = true) => {
    if (!file) return;
    if (!file.name.match(/\.(mp4|mov|avi)$/i)) {
      setUploadError("Please select a supported video file (.mp4, .mov, or .avi).");
      return;
    }
    try {
      const uploadConfig = await getUploadConfig();
      const maxBytes = Number(uploadConfig.max_upload_size_bytes) || 200 * 1024 * 1024;
      if (file.size > maxBytes) {
        setUploadError(`This video is ${(file.size / (1024 * 1024)).toFixed(1)} MB. The maximum allowed size is ${(maxBytes / (1024 * 1024)).toFixed(0)} MB.`);
        return;
      }
    } catch (error) {
      setUploadError(error.message || "Unable to verify the configured video upload limit.");
      return;
    }
    setSelectedFile(file);
    uploadIdRef.current = null;
    setUploadError("");
    if (autoStart) {
      handleStartUpload(file);
    }
  };

  const handleStartUpload = async (fileToUpload) => {
    const file = fileToUpload || selectedFile;
    if (!file || !mission?.id) return;

    setIsUploading(true);
    setUploadProgress(0);
    setUploadError("");
    setUploadStatusMsg("Starting video ingestion...");

    try {
      let result;
      if (file.size > 4 * 1024 * 1024) {
        uploadIdRef.current ||= `upl_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
        result = await uploadVideoChunk(mission.id, file, (info) => {
          const num = typeof info === "object" ? Number(info.progress ?? 0) : Number(info ?? 0);
          setUploadProgress(num);
          const chunkStr = typeof info === "object" && info.chunkIndex !== undefined && info.totalChunks
            ? `chunk ${info.chunkIndex}/${info.totalChunks} `
            : "";
          const speedStr = typeof info === "object" && info.speedMBps
            ? ` @ ${info.speedMBps} MB/s`
            : "";
          const byteStr = typeof info === "object" && info.totalBytes
            ? ` ${(info.uploadedBytes / (1024 * 1024)).toFixed(1)}/${(info.totalBytes / (1024 * 1024)).toFixed(1)} MB`
            : "";
          setUploadStatusMsg(info.retryStatus || `Uploading${byteStr} ${chunkStr}(${num}%${speedStr})`);
        }, undefined, { uploadId: uploadIdRef.current });
      } else {
        result = await uploadVideo(mission.id, file);
      }

      setUploadProgress(100);
      setUploadStatusMsg("Video uploaded successfully! Initializing player...");

      setFailed(false);
      setErrorMessage("");
      setShowReplaceModal(false);
      setSelectedFile(null);

      try {
        const refreshedMission = await getMission(mission.id, true);
        const refreshedVideoAvailable = refreshedMission?.video?.uploaded === true || Boolean(
          refreshedMission?.video?.size_bytes > 0 || refreshedMission?.video?.size_mb > 0 || refreshedMission?.video_path
        );
        if (refreshedVideoAvailable) {
          setCustomOverrideUrl(`/api/v1/missions/${mission.id}/video?t=${Date.now()}`);
        }
        window.dispatchEvent(new CustomEvent("aeromesh:mission_updated", { detail: { id: mission.id, mission: refreshedMission } }));
      } catch (refreshError) {
        console.debug("Mission refresh after video upload was unavailable:", refreshError);
      }

      setTimeout(() => {
        setIsUploading(false);
        setUploadProgress(0);
        setUploadStatusMsg("");
        if (videoRef.current) {
          videoRef.current.load();
        }
      }, 1000);
    } catch (err) {
      console.error("[VideoPlayer] Upload error:", err);
      setIsUploading(false);
      setUploadError(err.message || "Failed to upload video to this mission.");
    }
  };

  // ------------------------------------------------------------------
  // frame → currentTime (seeking)
  // ------------------------------------------------------------------
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !duration || !userSeekingRef.current) return;
    const totalF = mission?.video?.total_frames || mission?.frames || 1;
    const nextTime = ((frame - 1) / Math.max(1, totalF - 1)) * duration;
    if (Math.abs(video.currentTime - nextTime) > 0.005) {
      video.currentTime = nextTime;
    }
  }, [frame, duration, mission?.video?.total_frames, mission?.frames]);

  const stepFrame = useCallback((delta) => {
    const video = videoRef.current;
    const totalF = mission?.video?.total_frames || mission?.frames || 1;
    const nextFrame = Math.min(totalF, Math.max(1, frame + delta));
    userSeekingRef.current = true;
    setPlaying(false);
    setFrame(nextFrame);
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      video.currentTime = ((nextFrame - 1) / Math.max(1, totalF - 1)) * video.duration;
    }
  }, [frame, mission?.video?.total_frames, mission?.frames, setFrame, setPlaying]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      const tag = (e.target?.tagName || "").toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select") return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        stepFrame(-1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        stepFrame(1);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [stepFrame]);

  // ------------------------------------------------------------------
  // play / pause / speed
  // ------------------------------------------------------------------
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.playbackRate = Number(speed) || 1;
    if (playing) {
      setEnded(false);
      video.play().catch(() => setPlaying(false));
    } else {
      video.pause();
    }
  }, [playing, setPlaying, speed]);

  // ------------------------------------------------------------------
  // requestVideoFrameCallback (frame-accurate) + timeupdate fallback
  // ------------------------------------------------------------------
  const syncFrameFromMediaTime = useCallback((mediaTime) => {
    const video = videoRef.current;
    if (!video || !Number.isFinite(video.duration) || video.duration === 0) return;
    if (userSeekingRef.current) return;
    const totalF = mission?.video?.total_frames || mission?.frames || 1;
    const f = Math.min(
      totalF,
      Math.max(1, Math.round((mediaTime / video.duration) * (totalF - 1)) + 1)
    );
    setFrame(f);
  }, [setFrame, mission?.video?.total_frames, mission?.frames]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || typeof video.requestVideoFrameCallback !== "function") return;
    let active = true;
    let cbId = null;
    const onFrame = (_now, metadata) => {
      if (!active) return;
      syncFrameFromMediaTime(metadata?.mediaTime ?? video.currentTime);
      cbId = video.requestVideoFrameCallback(onFrame);
    };
    cbId = video.requestVideoFrameCallback(onFrame);
    return () => {
      active = false;
      if (cbId != null && typeof video.cancelVideoFrameCallback === "function") {
        video.cancelVideoFrameCallback(cbId);
      }
    };
  }, [syncFrameFromMediaTime, videoSrc]);

  const handleTimeUpdate = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (typeof video.requestVideoFrameCallback === "function") return;
    syncFrameFromMediaTime(video.currentTime);
  }, [syncFrameFromMediaTime]);

  const handleReplay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    setEnded(false);
    video.currentTime = 0;
    setPlaying(true);
  }, [setPlaying]);

  // ------------------------------------------------------------------
  // Object Detection Overlay — per-frame bounding box index
  // ------------------------------------------------------------------
  const detectionsByFrame = useMemo(() => {
    const map = {};
    const sources = [
      propDetections,
      propSemanticObjects,
      mission?.semantic_scene?.observations,
      mission?.semantic_scene?.objects,
      mission?.detections?.observations,
      Array.isArray(mission?.detections) ? mission?.detections : null,
      mission?.objects_3d,
      mission?.tracks,
    ];
    for (const src of sources) {
      if (!Array.isArray(src)) continue;
      for (const det of src) {
        if (!det) continue;
        let observations = det.observations;
        if (!observations && det.trajectory && Array.isArray(det.trajectory)) {
          const firstF = det.firstSeen ?? det.first_seen ?? 0;
          const lastF = det.lastSeen ?? det.last_seen ?? firstF;
          const traj = det.trajectory;
          observations = traj.map((pt, idx) => {
            const fNum = traj.length > 1 ? Math.round(firstF + (idx * (lastF - firstF)) / (traj.length - 1)) : firstF;
            return {
              frame: fNum,
              bbox: [pt[0] - 20, pt[1] - 20, pt[0] + 20, pt[1] + 20],
              confidence: det.confidence ?? 0.6,
              class: det.class ?? det.class_name ?? "vehicle",
              track_id: det.trackId ?? det.track_id ?? "",
            };
          });
        } else if (!observations) {
          observations = (det.bbox || det.bbox_2d || det.boundingBox || det.bounding_box) ? [det] : [];
        }

        for (const obs of observations) {
          if (!obs) continue;
          const rawFi = obs.frame_index ?? obs.frame_id ?? obs.frame ?? det.frame_index ?? det.frame_id ?? det.frame;
          if (rawFi == null) continue;
          let key;
          if (typeof rawFi === "number") {
            key = rawFi;
          } else {
            const digits = String(rawFi).match(/\d+/);
            if (digits) key = parseInt(digits[0], 10);
            else continue;
          }

          const bbox = obs.bbox || obs.bbox_2d || obs.boundingBox || obs.bounding_box || det.bbox || det.bbox_2d || det.boundingBox || det.bounding_box;
          if (!bbox || bbox.length < 4) continue;
          const entry = {
            bbox,
            cls: obs.class || obs.class_name || det.class || det.class_name || det.category || "object",
            track_id: obs.track_id || obs.trackId || det.track_id || det.trackId || det.object_id || "",
            confidence: obs.confidence ?? det.confidence ?? det.mean_confidence ?? null,
          };
          if (!map[key]) map[key] = [];
          map[key].push(entry);
        }
      }
    }
    return map;
  }, [propDetections, propSemanticObjects, mission]);

  // Draw detection bounding boxes on overlay canvas (Section A1, B3)
  useEffect(() => {
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const rect = video.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    canvas.style.width = `${rect.width}px`;
    canvas.style.height = `${rect.height}px`;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, rect.width, rect.height);

    // Look for real observations within sampling interval (Section A1)
    let dets = detectionsByFrame[frame] || [];
    let isPredicted = false;
    if (dets.length === 0) {
      const frameKeys = Object.keys(detectionsByFrame).map(Number);
      let closestDiff = Infinity;
      let closestKey = null;
      for (const k of frameKeys) {
        const diff = Math.abs(k - frame);
        if (diff < closestDiff) {
          closestDiff = diff;
          closestKey = k;
        }
      }
      if (closestKey != null && closestDiff <= 15) {
        dets = detectionsByFrame[closestKey] || [];
        isPredicted = true;
      }
    }

    if (dets.length === 0) {
      renderedBoxesRef.current = [];
      return;
    }

    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh || !rect.width || !rect.height) {
      renderedBoxesRef.current = [];
      return;
    }
    const renderedRect = computeRenderedVideoRect({
      videoWidth: vw,
      videoHeight: vh,
      elementWidth: rect.width,
      elementHeight: rect.height,
      objectFit: "contain",
    });

    const CLASS_COLORS = {
      car: "#22d3ee", truck: "#f59e0b", bus: "#a78bfa", van: "#34d399",
      motorcycle: "#fb923c", bicycle: "#818cf8", tricycle: "#06b6d4",
      "awning-tricycle": "#06b6d4",
      person: "#f43f5e", pedestrian: "#f43f5e", people: "#f43f5e", human: "#f43f5e",
      vehicle: "#22d3ee", automobile: "#22d3ee",
      boat: "#3b82f6", ship: "#3b82f6", vessel: "#3b82f6",
      fire: "#ef4444", smoke: "#9ca3af", damage: "#dc2626",
      building: "#a3e635", infrastructure: "#facc15",
    };

    const getClassColor = (clsName) => {
      const key = String(clsName || "object").toLowerCase();
      if (CLASS_COLORS[key]) return CLASS_COLORS[key];
      let hash = 0;
      for (let i = 0; i < key.length; i++) {
        hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
      }
      return `hsl(${hash % 360}, 78%, 58%)`;
    };

    const currentRenderedBoxes = [];

    for (const det of dets) {
      const box = mapBboxToRenderedRect(det.bbox, renderedRect);
      if (!box) continue;
      const x1 = box.x;
      const y1 = box.y;
      const x2 = box.x + box.w;
      const y2 = box.y + box.h;
      const w = box.w;
      const h = box.h;
      if (!Number.isFinite(w) || !Number.isFinite(h) || w < 2 || h < 2) continue;

      const tid = det.track_id || det.object_id;
      const isSelected = activeSelectedId && (tid === activeSelectedId || `OBJ_${tid}` === activeSelectedId || activeSelectedId === `OBJ_${tid}`);
      const isHovered = hoveredId && (tid === hoveredId || `OBJ_${tid}` === hoveredId);

      currentRenderedBoxes.push({
        track_id: tid,
        object_id: det.object_id || `OBJ_${tid}`,
        bbox: [x1, y1, x2, y2],
        w,
        h,
        det,
      });

      const color = isSelected ? "#fbbf24" : isHovered ? "#38bdf8" : getClassColor(det.cls);
      const confStr = det.confidence != null ? ` ${Math.round(det.confidence * (det.confidence <= 1 ? 100 : 1))}%` : "";
      const predLabel = isPredicted ? " (predicted)" : "";
      const label = `${(det.cls || "OBJ").toUpperCase()}${det.track_id ? ` (${det.track_id})` : ""}${confStr}${predLabel}`;

      // Semi-transparent fill (works for both hex and hsl colors)
      ctx.save();
      ctx.globalAlpha = isSelected ? 0.16 : isHovered ? 0.12 : 0.08;
      ctx.fillStyle = color;
      ctx.fillRect(x1, y1, w, h);
      ctx.restore();

      // Box border (dashed if predicted)
      ctx.strokeStyle = color;
      ctx.lineWidth = isSelected ? 3 : isHovered ? 2.5 : 1.5;
      ctx.setLineDash(isPredicted ? [4, 4] : []);
      ctx.strokeRect(x1, y1, w, h);
      ctx.setLineDash([]);

      // Corner accents
      const cornerLen = Math.min(14, w / 3.5, h / 3.5);
      ctx.lineWidth = isSelected ? 3.5 : 2.5;
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.moveTo(x1, y1 + cornerLen); ctx.lineTo(x1, y1); ctx.lineTo(x1 + cornerLen, y1); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x2 - cornerLen, y1); ctx.lineTo(x2, y1); ctx.lineTo(x2, y1 + cornerLen); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x1, y2 - cornerLen); ctx.lineTo(x1, y2); ctx.lineTo(x1 + cornerLen, y2); ctx.stroke();
      ctx.beginPath(); ctx.moveTo(x2 - cornerLen, y2); ctx.lineTo(x2, y2); ctx.lineTo(x2, y2 - cornerLen); ctx.stroke();

      // Label background pill
      ctx.font = "bold 11px 'Inter', 'Segoe UI', sans-serif";
      const metrics = ctx.measureText(label);
      const labelW = metrics.width + 12;
      const labelH = 18;
      const labelY = y1 > labelH + 4 ? y1 - labelH - 2 : y1 + 2;

      const lx = x1;
      const ly = labelY;
      const lr = 3;
      ctx.fillStyle = color + "dd";
      ctx.beginPath();
      ctx.moveTo(lx + lr, ly);
      ctx.lineTo(lx + labelW - lr, ly);
      ctx.quadraticCurveTo(lx + labelW, ly, lx + labelW, ly + lr);
      ctx.lineTo(lx + labelW, ly + labelH - lr);
      ctx.quadraticCurveTo(lx + labelW, ly + labelH, lx + labelW - lr, ly + labelH);
      ctx.lineTo(lx + lr, ly + labelH);
      ctx.quadraticCurveTo(lx, ly + labelH, lx, ly + labelH - lr);
      ctx.lineTo(lx, ly + lr);
      ctx.quadraticCurveTo(lx, ly, lx + lr, ly);
      ctx.closePath();
      ctx.fill();

      ctx.fillStyle = "#000000";
      ctx.fillText(label, x1 + 6, labelY + 13);
    }

    renderedBoxesRef.current = currentRenderedBoxes;
  }, [frame, detectionsByFrame, activeSelectedId, hoveredId]);

  const handleCanvasMouseMove = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = renderedBoxesRef.current.find(
      (b) => x >= b.bbox[0] && x <= b.bbox[2] && y >= b.bbox[1] && y <= b.bbox[3]
    );
    setHoveredId(hit ? (hit.track_id || hit.object_id) : null);
  };

  const handleCanvasMouseLeave = () => {
    setHoveredId(null);
  };

  const handleCanvasClick = (e) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const hit = renderedBoxesRef.current.find(
      (b) => x >= b.bbox[0] && x <= b.bbox[2] && y >= b.bbox[1] && y <= b.bbox[3]
    );
    if (hit) {
      const tid = hit.track_id || hit.object_id;
      setInternalSelectedId(tid);
      if (onSelectObject) onSelectObject(tid);
    } else {
      setInternalSelectedId(null);
      if (onSelectObject) onSelectObject(null);
    }
  };

  // Resize overlay canvas when video element resizes
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const ro = new ResizeObserver(() => {
      const canvas = canvasRef.current;
      if (!canvas || !video) return;
      const rect = video.getBoundingClientRect();
      canvas.style.width = `${rect.width}px`;
      canvas.style.height = `${rect.height}px`;
    });
    ro.observe(video);
    return () => ro.disconnect();
  }, []);

  // ------------------------------------------------------------------
  // Drag & drop handlers
  // ------------------------------------------------------------------
  const handleDragOver = (e) => { e.preventDefault(); setIsDragging(true); };
  const handleDragLeave = () => { setIsDragging(false); };
  const handleDrop = (e) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer?.files?.[0]) {
      handleFileSelect(e.dataTransfer.files[0], true);
    }
  };

  const currentFrameDetections = detectionsByFrame[frame] || detectionsByFrame[frame - 1] || [];
  const detectionCount = currentFrameDetections.length;

  // ------------------------------------------------------------------
  // RENDER: Unavailable / Error State with In-Player Re-Upload UI
  // ------------------------------------------------------------------
  if (failed || !videoSrc) {
    return (
      <div className="video-player-container">
        <div
          className={`video-unavailable-state ${isDragging ? "dragging-over" : ""}`}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
        >
          <div className="video-unavailable-inner">
            <div className="video-alert-icon-box">
              <Icon name="VideoOff" size={36} />
            </div>

            <div className="video-alert-title">
              {missionUploading || isUploading ? t("video.uploading") : t("video.notUploaded")}
            </div>

            <div className="video-alert-description">
              {errorMessage || `Flight video stream asset could not be loaded for mission "${mission?.name || mission?.id}".`}
            </div>

            <div className="video-reupload-box">
              <input
                ref={fileInputRef}
                type="file"
                accept="video/mp4,video/quicktime,video/x-matroska,video/avi"
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files?.[0]) handleFileSelect(e.target.files[0], true);
                }}
              />

              {!selectedFile ? (
                <div className="upload-prompt-row">
                  <button
                    className="btn-select-video-file"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isUploading}
                  >
                    <Icon name="Upload" size={16} />
                    <span>Upload / Re-Upload Video</span>
                  </button>
                  <span className="upload-drag-hint">or drag &amp; drop MP4/MOV file here</span>
                </div>
              ) : (
                <div className="upload-selected-file-card">
                  <div className="file-info-header">
                    <Icon name="Film" size={16} />
                    <span className="file-name" title={selectedFile.name}>
                      {selectedFile.name}
                    </span>
                    <span className="file-size">
                      ({(selectedFile.size / (1024 * 1024)).toFixed(1)} MB)
                    </span>
                  </div>

                  {isUploading ? (
                    <div className="upload-progress-container">
                      <div className="upload-progress-bar">
                        <div
                          className="upload-progress-fill"
                          style={{ width: `${Math.round(Number(uploadProgress?.progress ?? uploadProgress ?? 0))}%` }}
                        />
                      </div>
                      <div className="upload-progress-text">
                        <span>{String(uploadStatusMsg || "")}</span>
                        <span>{Math.round(Number(uploadProgress?.progress ?? uploadProgress ?? 0))}%</span>
                      </div>
                    </div>
                  ) : (
                    <div className="upload-confirm-buttons">
                      <button className="btn-cancel-file" onClick={() => setSelectedFile(null)}>
                        Change File
                      </button>
                      <button className="btn-submit-upload" onClick={() => handleStartUpload()}>
                        <Icon name="UploadCloud" size={15} />
                        Attach &amp; Launch Video
                      </button>
                    </div>
                  )}
                </div>
              )}

              {uploadError && (
                <div className="upload-error-alert">
                  <Icon name="AlertCircle" size={14} />
                  <span>{uploadError}</span>
                  {selectedFile && (
                    <button type="button" onClick={() => handleStartUpload(selectedFile)}>
                      Retry upload
                    </button>
                  )}
                </div>
              )}
            </div>

            <div className="video-diagnostics-row">
              <button
                className="btn-retry-stream"
                onClick={() => {
                  setAttemptIndex(0);
                  setFailed(false);
                  setErrorMessage("");
                  setLoading(true);
                  setRetryCount((prev) => prev + 1);
                }}
              >
                <Icon name="RefreshCw" size={13} />
                <span>Retry Stream Connection</span>
              </button>
              <span className="endpoint-hint">
                Target: <code>{activeCandidateUrl || directUrl || "None"}</code>
              </span>
            </div>
          </div>
        </div>
      </div>
    );
  }

  // ------------------------------------------------------------------
  // RENDER: Active Video Player with Detection Overlay
  // ------------------------------------------------------------------
  return (
    <div className="video-player-container" style={{ position: "relative" }}>
      <input
        ref={replaceFileInputRef}
        type="file"
        accept="video/mp4,video/quicktime,video/x-matroska,video/avi"
        style={{ display: "none" }}
        onChange={(e) => {
          if (e.target.files?.[0]) handleFileSelect(e.target.files[0], true);
        }}
      />

      <div className="video-player-top-actions">
        <button
          className="btn-player-reupload"
          onClick={() => replaceFileInputRef.current?.click()}
          disabled={isUploading}
          title="Re-upload or replace video footage for this mission"
        >
          <Icon name="Upload" size={12} />
          <span>{isUploading ? "Uploading..." : "Replace Video"}</span>
        </button>
      </div>

      <video
        key={`${mission?.id}-${attemptIndex}-${retryCount}-${customOverrideUrl}`}
        ref={videoRef}
        className="mission-video-element"
        src={videoSrc}
        preload="metadata"
        playsInline
        muted
        onCanPlay={() => { setLoading(false); setWakingServer(false); setBuffering(false); }}
        onLoadedMetadata={(e) => { setDuration(e.currentTarget.duration); setLoading(false); setWakingServer(false); }}
        onWaiting={() => setBuffering(true)}
        onPlaying={() => setBuffering(false)}
        onTimeUpdate={handleTimeUpdate}
        onPlay={() => { setPlaying(true); setEnded(false); }}
        onPause={() => setPlaying(false)}
        onEnded={() => { setPlaying(false); setEnded(true); }}
        onSeeking={() => { userSeekingRef.current = true; setBuffering(true); }}
        onSeeked={() => { userSeekingRef.current = false; setBuffering(false); }}
        onError={handleVideoError}
      />
      {loading && wakingServer && !failed && (
        <div role="status" style={{ position: "absolute", top: 12, left: 12, zIndex: 15, padding: "6px 12px", borderRadius: 6, background: "rgba(15, 23, 42, 0.85)", color: "#38d7ff", fontSize: 12, fontWeight: 600 }}>
          Waking media server…
        </div>
      )}

      {/* Object Detection Bounding Box Overlay Canvas (Interactive: B3) */}
      <canvas
        ref={canvasRef}
        className="video-canvas"
        onClick={handleCanvasClick}
        onMouseMove={handleCanvasMouseMove}
        onMouseLeave={handleCanvasMouseLeave}
        style={{
          position: "absolute",
          top: 0,
          left: 0,
          width: "100%",
          height: "100%",
          pointerEvents: "auto",
          cursor: hoveredId ? "pointer" : "default",
          zIndex: 10,
          background: "transparent",
        }}
      />

      {/* Entry / Exit Timeline Ticks (Section C4) */}
      {entryExitData?.events && entryExitData.events.length > 0 && duration > 0 && (
        <div
          className="video-entry-exit-timeline"
          style={{
            position: "absolute",
            bottom: "6px",
            left: "14px",
            right: "14px",
            height: "8px",
            pointerEvents: "auto",
            zIndex: 15,
            display: "flex",
            alignItems: "center",
          }}
        >
          {entryExitData.events.map((ev, i) => {
            const pct = Math.min(100, Math.max(0, (ev.time_s / duration) * 100));
            const isEntry = ev.type === "ENTRY";
            return (
              <button
                key={`ee-${ev.type}-${ev.track_id}-${i}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setFrame(ev.frame_idx);
                  if (videoRef.current) {
                    videoRef.current.currentTime = ev.time_s;
                  }
                  if (onSelectObject) onSelectObject(ev.track_id);
                  setInternalSelectedId(ev.track_id);
                }}
                title={`${ev.type}: ${ev.class || "object"} (${ev.track_id}) at ${ev.time_s}s (f${ev.frame_idx})`}
                style={{
                  position: "absolute",
                  left: `${pct}%`,
                  transform: "translateX(-50%)",
                  width: "8px",
                  height: "8px",
                  borderRadius: "50%",
                  background: isEntry ? "#22c55e" : "#ef4444",
                  border: "1.5px solid #ffffff",
                  cursor: "pointer",
                  padding: 0,
                  boxShadow: `0 0 6px ${isEntry ? "#22c55e" : "#ef4444"}`,
                }}
              />
            );
          })}
        </div>
      )}

      {/* Interactive Object Info Card (Section B3) */}
      {activeSelectedId && (
        <ObjectDetailCard
          missionId={mission?.id}
          objectId={activeSelectedId}
          currentFrame={frame}
          onSeekFrame={(f) => {
            setFrame(f);
            if (videoRef.current && Number.isFinite(videoRef.current.duration) && videoRef.current.duration > 0) {
              const totalF = mission?.video?.total_frames || mission?.frames || 1;
              videoRef.current.currentTime = (f / totalF) * videoRef.current.duration;
            }
          }}
          onShowIn3D={(obj) => {
            if (onShowIn3D) onShowIn3D(obj);
          }}
          onClose={() => {
            setInternalSelectedId(null);
            if (onSelectObject) onSelectObject(null);
          }}
          viewContext="video"
        />
      )}

      {/* Detection Count HUD Badge */}
      {detectionCount > 0 && (
        <div
          style={{
            position: "absolute",
            top: "8px",
            left: "8px",
            background: "rgba(6, 16, 23, 0.88)",
            backdropFilter: "blur(8px)",
            border: "1px solid rgba(56, 189, 248, 0.3)",
            borderRadius: "6px",
            padding: "4px 10px",
            display: "flex",
            alignItems: "center",
            gap: "6px",
            zIndex: 15,
            fontSize: "11px",
            fontWeight: 600,
            color: "#38bdf8",
            letterSpacing: "0.04em",
          }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="#22d3ee" strokeWidth="2.5">
            <rect x="1" y="1" width="22" height="22" rx="3" />
            <circle cx="12" cy="12" r="3" fill="#22d3ee" />
          </svg>
          {detectionCount} DETECTION{detectionCount !== 1 ? "S" : ""} · F{frame}
        </div>
      )}

      {isUploading && (
        <div
          className="video-upload-overlay"
          style={{
            position: "absolute", inset: 0,
            background: "rgba(10, 15, 25, 0.88)", backdropFilter: "blur(6px)",
            display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center",
            zIndex: 40, padding: "24px",
          }}
        >
          <div style={{ maxWidth: 440, width: "100%", textAlign: "center" }}>
            <div style={{ fontSize: "14px", fontWeight: 600, color: "#38bdf8", marginBottom: "6px", letterSpacing: "0.04em" }}>
              INGESTING NEW MISSION FOOTAGE
            </div>
            <div style={{ fontSize: "12px", color: "rgba(255,255,255,0.7)", marginBottom: "16px" }}>
              {selectedFile?.name || "Video file"} ({(Number(selectedFile?.size || 0) / (1024 * 1024)).toFixed(1)} MB)
            </div>
            <div style={{ width: "100%", height: 8, background: "rgba(255,255,255,0.12)", borderRadius: 4, overflow: "hidden", marginBottom: 10 }}>
              <div style={{
                width: `${Math.round(Number(uploadProgress?.progress ?? uploadProgress ?? 0))}%`,
                height: "100%", background: "linear-gradient(90deg, #38bdf8, #818cf8)", transition: "width 0.2s ease",
              }} />
            </div>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "12px", color: "rgba(255,255,255,0.6)" }}>
              <span>{uploadStatusMsg || "Uploading chunks..."}</span>
              <span style={{ fontWeight: 600, color: "#38bdf8" }}>
                {Math.round(Number(uploadProgress?.progress ?? uploadProgress ?? 0))}%
              </span>
            </div>
          </div>
        </div>
      )}

      {buffering && !ended && (
        <div className="video-buffering-overlay" aria-live="polite">
          <div className="buffering-text">◌ BUFFERING STREAM…</div>
        </div>
      )}

      {ended && (
        <div className="video-ended-overlay">
          <div className="ended-title">MISSION FOOTAGE COMPLETE</div>
          <button id="video-replay-btn" className="btn-video-replay" onClick={handleReplay}>
            ↺ REPLAY
          </button>
        </div>
      )}

      {loading && (
        <div className="video-loading" aria-live="polite">
          <i />
          STREAMING FLIGHT FOOTAGE FOR {mission?.name?.toUpperCase?.() || mission?.id || "MISSION"}
        </div>
      )}
    </div>
  );
}
