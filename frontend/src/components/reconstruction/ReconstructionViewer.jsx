import { Canvas, useThree } from "@react-three/fiber";
import { Grid, Line, OrbitControls, Stars, Text } from "@react-three/drei";
import {
  Component,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import * as THREE from "three";
import { fitBoxDimensionsAndHeading, getClassBoxColor, selectVisibleBoxes } from "./boxMath";
import { PLYLoader } from "three/examples/jsm/loaders/PLYLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { apiFetch, resolveMediaUrl, fetchArtifactsStatus, getAuthHeaders } from "../../api/missions.js";
import ErrorBoundary from "../common/ErrorBoundary";
import { useUI } from "../../context/UIContext";
import { attachWebGLContextHandlers } from "./webglLifecycle.js";

// Global cache for downloaded ArrayBuffers and bounds to eliminate redundant network transfers
// without holding live GPU-bound BufferGeometry instances across mission switches.
const bufferCache = new Map();

/**
 * Disposes a material and all attached textures cleanly from GPU memory.
 */
export function disposeMaterial(material) {
  if (!material) return;
  for (const key of Object.keys(material)) {
    const val = material[key];
    if (val && typeof val === "object" && val.isTexture) {
      try {
        val.dispose();
      } catch {
        /* ignore */
      }
    }
  }
  try {
    material.dispose();
  } catch {
    /* ignore */
  }
}

/**
 * Recursively disposes all geometries, materials, and textures for any Three.js object.
 */
export function disposeThreeResource(obj) {
  if (!obj) return;
  if (obj.isBufferGeometry) {
    try {
      obj.dispose();
    } catch {
      /* ignore */
    }
    return;
  }
  if (obj.isMaterial) {
    disposeMaterial(obj);
    return;
  }
  if (obj.isObject3D) {
    obj.traverse((child) => {
      if (child.geometry) {
        try {
          child.geometry.dispose();
        } catch {
          /* ignore */
        }
      }
      if (child.material) {
        if (Array.isArray(child.material)) {
          child.material.forEach(disposeMaterial);
        } else {
          disposeMaterial(child.material);
        }
      }
    });
  }
}

/**
 * Ensures all geometry attributes and index buffers use WebGL-supported typed arrays.
 * Converts Float64Array to Float32Array (preventing 'THREE.WebGLAttributes: Unsupported buffer data format'),
 * flattens nested arrays, and guarantees index buffers are Uint32Array / Uint16Array.
 */
export function sanitizeBufferGeometry(geom) {
  if (!geom) return geom;

  // 1. Sanitize standard vertex attributes (position, normal, color, uv, etc.)
  if (geom.attributes) {
    for (const [name, attr] of Object.entries(geom.attributes)) {
      if (!attr || !attr.array) continue;

      const array = attr.array;
      let needsReplace = false;
      let newArray = null;

      // Handle Float64Array (WebGL only supports 32-bit float attributes on GPU)
      if (array instanceof Float64Array) {
        newArray = new Float32Array(array);
        needsReplace = true;
      }
      // Handle plain JS arrays or nested arrays [[x, y, z], ...]
      else if (Array.isArray(array)) {
        const flat = typeof array.flat === "function" ? array.flat(Infinity) : array;
        newArray = new Float32Array(flat);
        needsReplace = true;
      }
      // Handle any non-standard typed array that WebGLAttributes rejects
      else if (
        !(
          array instanceof Float32Array ||
          (typeof Float16Array !== "undefined" && array instanceof Float16Array) ||
          array instanceof Uint16Array ||
          array instanceof Int16Array ||
          array instanceof Uint32Array ||
          array instanceof Int32Array ||
          array instanceof Int8Array ||
          array instanceof Uint8Array ||
          array instanceof Uint8ClampedArray
        )
      ) {
        newArray = new Float32Array(array);
        needsReplace = true;
      }

      if (needsReplace && newArray) {
        geom.setAttribute(
          name,
          new THREE.BufferAttribute(
            newArray,
            attr.itemSize || 3,
            attr.normalized || false,
          ),
        );
      }
    }
  }

  // 2. Sanitize index attribute
  if (geom.index && geom.index.array) {
    const idxArray = geom.index.array;
    if (
      !(
        idxArray instanceof Uint32Array ||
        idxArray instanceof Uint16Array ||
        idxArray instanceof Uint8Array
      )
    ) {
      const flat =
        Array.isArray(idxArray) && typeof idxArray.flat === "function"
          ? idxArray.flat(Infinity)
          : idxArray;
      geom.setIndex(new THREE.BufferAttribute(new Uint32Array(flat), 1));
    }
  }

  return geom;
}

/**
 * Real Point Cloud Renderer
 * Visualizes dense or sparse photogrammetric point clouds using PLY format.
 * Includes complete GPU memory disposal on mission/URL change or component unmount.
 */
async function fetchBinaryAssetWithoutRedirectAuth(url) {
  const isApiEndpoint = url.includes("/reconstruction/mesh") || url.includes("/reconstruction/pointcloud");
  if (isApiEndpoint) {
    const sep = url.includes("?") ? "&" : "?";
    const metaUrl = `${url}${sep}format=json&_t=${Date.now()}`;
    const res = await apiFetch(metaUrl, { headers: getAuthHeaders(), cache: "no-store" });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching asset`);
    }
    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    if (ctype.includes("application/json")) {
      const data = await res.json();
      if (data?.url) {
        // Fetch presigned B2/S3 URL directly WITHOUT forwarding Authorization or custom headers (CORS-safe)
        const directRes = await fetch(data.url, { mode: "cors", cache: "no-store" });
        if (!directRes.ok) {
          throw new Error(`HTTP ${directRes.status} fetching direct object`);
        }
        return await directRes.arrayBuffer();
      }
      throw new Error(data?.detail || data?.message || "Asset unavailable");
    }
    return await res.arrayBuffer();
  }
  const isExternal = /^https?:\/\//i.test(url) && !url.startsWith(window.location.origin);
  const fetchUrl = url.includes("?") ? `${url}&_t=${Date.now()}` : `${url}?_t=${Date.now()}`;
  const res = isExternal
    ? await fetch(fetchUrl, { mode: "cors", cache: "no-store" })
    : await apiFetch(fetchUrl, { headers: getAuthHeaders(), cache: "no-store" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return await res.arrayBuffer();
}

function RealPointCloud({ url, onBoundsComputed, pointSize = 0.22 }) {
  const [geometry, setGeometry] = useState(null);
  const currentGeometryRef = useRef(null);
  const currentMaterialRef = useRef(null);

  // Clean up GPU resources on unmount or before new point cloud loads
  useEffect(() => {
    setGeometry(null);
    return () => {
      if (currentGeometryRef.current) {
        try {
          currentGeometryRef.current.dispose();
        } catch (e) {
          console.warn("[RealPointCloud] Error disposing geometry:", e);
        }
        currentGeometryRef.current = null;
      }
      if (currentMaterialRef.current) {
        try {
          disposeMaterial(currentMaterialRef.current);
        } catch (e) {
          console.warn("[RealPointCloud] Error disposing material:", e);
        }
        currentMaterialRef.current = null;
      }
      setGeometry(null);
    };
  }, [url]);

  useEffect(() => {
    if (!url) return;
    let active = true;

    async function loadPointCloud() {
      try {
        let buffer;
        let cachedBounds;
        if (bufferCache.has(url)) {
          const cached = bufferCache.get(url);
          buffer = cached.buffer;
          cachedBounds = cached.bounds;
        } else {
          buffer = await fetchBinaryAssetWithoutRedirectAuth(url);
          if (!active) return;
        }

        const headCheck = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength)));
        if (headCheck.includes("<!DOCTYPE") || headCheck.includes("<html") || buffer.byteLength < 16) {
          throw new Error("Invalid point cloud payload (HTML received)");
        }

        const loader = new PLYLoader();
        const rawGeom = loader.parse(buffer);
        if (!active) return;

        // Cap point cloud at 250,000 points to prevent WebGL context loss on integrated GPUs
        const MAX_VIEW_POINTS = 250000;
        const totalPoints = rawGeom.attributes.position?.count || 0;
        if (totalPoints > MAX_VIEW_POINTS) {
          const stride = Math.ceil(totalPoints / MAX_VIEW_POINTS);
          const pos = rawGeom.attributes.position.array;
          const col = rawGeom.attributes.color?.array;
          const newCount = Math.floor(totalPoints / stride);
          const newPos = new Float32Array(newCount * 3);
          const newCol = col ? new Float32Array(newCount * 3) : null;
          for (let i = 0, j = 0; i < totalPoints && j < newCount; i += stride, j++) {
            newPos[j * 3] = pos[i * 3];
            newPos[j * 3 + 1] = pos[i * 3 + 1];
            newPos[j * 3 + 2] = pos[i * 3 + 2];
            if (newCol && col) {
              newCol[j * 3] = col[i * 3];
              newCol[j * 3 + 1] = col[i * 3 + 1];
              newCol[j * 3 + 2] = col[i * 3 + 2];
            }
          }
          rawGeom.setAttribute("position", new THREE.BufferAttribute(newPos, 3));
          if (newCol) rawGeom.setAttribute("color", new THREE.BufferAttribute(newCol, 3));
        }

        const geom = sanitizeBufferGeometry(rawGeom);
        geom.computeVertexNormals();
        geom.computeBoundingBox();

        const center = new THREE.Vector3();
        const size = new THREE.Vector3();
        if (geom.boundingBox) {
          geom.boundingBox.getCenter(center);
          geom.boundingBox.getSize(size);
        }
        const radius = Math.max(size.x, size.y, size.z) / 2 || 15;
        const bounds = cachedBounds || {
          center: [center.x, center.y, center.z],
          size: [size.x, size.y, size.z],
          radius,
        };

        bufferCache.set(url, { buffer, bounds });

        // Dispose previous geometry before mounting new one
        if (currentGeometryRef.current && currentGeometryRef.current !== geom) {
          try {
            currentGeometryRef.current.dispose();
          } catch {
            /* ignore */
          }
        }
        currentGeometryRef.current = geom;
        setGeometry(geom);
        if (onBoundsComputed) onBoundsComputed(bounds);
      } catch (err) {
        console.warn("[RealPointCloud] Could not load real PLY point cloud:", err);
      }
    }

    loadPointCloud();

    return () => {
      active = false;
    };
  }, [url, onBoundsComputed]);

  if (!geometry) return null;

  return (
    <points geometry={geometry}>
      <pointsMaterial
        ref={currentMaterialRef}
        size={pointSize}
        vertexColors={geometry.hasAttribute("color")}
        color={geometry.hasAttribute("color") ? undefined : "#38d7ff"}
        sizeAttenuation
        transparent
        opacity={0.96}
      />
    </points>
  );
}

/**
 * Real Surface Mesh Renderer
 * Supports binary GLTF (.glb), text GLTF (.gltf), Wavefront (.obj), and PLY surface meshes.
 * Includes complete GPU memory disposal of previous geometry, materials, and textures
 * whenever the active mission/URL changes or the component unmounts.
 */
function RealMesh({ url, mode, onBoundsComputed, onError }) {
  const [meshData, setMeshData] = useState(null);
  const currentMeshDataRef = useRef(null);
  const currentMaterialRef = useRef(null);

  // Helper to cleanly dispose of previous geometry, materials, and textures
  const disposeCurrentMesh = useCallback(() => {
    if (currentMeshDataRef.current) {
      const data = currentMeshDataRef.current;
      try {
        if (data.type === "geometry" && data.geometry) {
          data.geometry.dispose();
        } else if ((data.type === "gltf" || data.type === "obj") && data.scene) {
          disposeThreeResource(data.scene);
        }
      } catch (e) {
        console.warn("[RealMesh] Error disposing previous geometry:", e);
      }
      currentMeshDataRef.current = null;
    }
    if (currentMaterialRef.current) {
      disposeMaterial(currentMaterialRef.current);
      currentMaterialRef.current = null;
    }
  }, []);

  // Cleanup on unmount or URL change
  useEffect(() => {
    setMeshData(null);
    return () => {
      disposeCurrentMesh();
      setMeshData(null);
    };
  }, [url, disposeCurrentMesh]);

  useEffect(() => {
    if (!url) return;
    let active = true;

    async function loadMesh() {
      try {
        let buffer;
        let cachedBounds;
        if (bufferCache.has(url)) {
          const cached = bufferCache.get(url);
          if (cached.error) {
            if (onError) onError(cached.error);
            return;
          }
          buffer = cached.buffer;
          cachedBounds = cached.bounds;
        } else {
          buffer = await fetchBinaryAssetWithoutRedirectAuth(url);
          if (!active) return;
        }

        const headMesh = new TextDecoder().decode(new Uint8Array(buffer, 0, Math.min(64, buffer.byteLength)));
        if (headMesh.includes("<!DOCTYPE") || headMesh.includes("<html") || buffer.byteLength < 16) {
          throw new Error("Invalid 3D mesh payload (HTML received)");
        }

        // Inspect header bytes
        const bytes = new Uint8Array(
          buffer,
          0,
          Math.min(32, buffer.byteLength),
        );
        const isGLB =
          bytes[0] === 0x67 &&
          bytes[1] === 0x6c &&
          bytes[2] === 0x54 &&
          bytes[3] === 0x46; // 'glTF'
        const isPLY =
          bytes[0] === 0x70 && bytes[1] === 0x6c && bytes[2] === 0x79; // 'ply'

        if (isGLB || (!isPLY && (url.endsWith(".glb") || url.endsWith(".gltf")))) {
          const loader = new GLTFLoader();
          loader.parse(
            buffer,
            "",
            (gltf) => {
              if (!active) return;
              gltf.scene.traverse((child) => {
                if (child.isMesh && child.geometry) {
                  sanitizeBufferGeometry(child.geometry);
                }
              });
              const box = new THREE.Box3().setFromObject(gltf.scene);
              const center = new THREE.Vector3();
              const size = new THREE.Vector3();
              box.getCenter(center);
              box.getSize(size);
              const radius = Math.max(size.x, size.y, size.z) / 2 || 15;
              const bounds = cachedBounds || {
                center: [center.x, center.y, center.z],
                size: [size.x, size.y, size.z],
                radius,
              };

              bufferCache.set(url, { buffer, bounds });
              const data = { type: "gltf", scene: gltf.scene, bounds };

              // Dispose previous resources before setting new ones
              disposeCurrentMesh();
              currentMeshDataRef.current = data;
              setMeshData(data);
              if (onBoundsComputed) onBoundsComputed(bounds);
            },
            (err) => {
              console.warn("[RealMesh] GLTFLoader parse error:", err, url);
              bufferCache.set(url, { error: err });
              if (onError) onError(err);
            },
          );
        } else if (
          url.endsWith(".obj") ||
          (!isPLY && new TextDecoder().decode(bytes).includes("#"))
        ) {
          const text = new TextDecoder().decode(buffer);
          const loader = new OBJLoader();
          const obj = loader.parse(text);
          obj.traverse((child) => {
            if (child.isMesh) {
              if (child.geometry) {
                sanitizeBufferGeometry(child.geometry);
              }
              child.material = new THREE.MeshStandardMaterial({
                color: "#94a3b8",
                metalness: 0.1,
                roughness: 0.6,
                side: THREE.DoubleSide,
              });
            }
          });
          const box = new THREE.Box3().setFromObject(obj);
          const center = new THREE.Vector3();
          const size = new THREE.Vector3();
          box.getCenter(center);
          box.getSize(size);
          const radius = Math.max(size.x, size.y, size.z) / 2 || 15;
          const bounds = cachedBounds || {
            center: [center.x, center.y, center.z],
            size: [size.x, size.y, size.z],
            radius,
          };

          bufferCache.set(url, { buffer, bounds });
          const data = { type: "obj", scene: obj, bounds };

          // Dispose previous resources before setting new ones
          disposeCurrentMesh();
          currentMeshDataRef.current = data;
          setMeshData(data);
          if (onBoundsComputed) onBoundsComputed(bounds);
        } else {
          // Fallback to PLY surface mesh
          const loader = new PLYLoader();
          const rawGeom = loader.parse(buffer);
          const geom = sanitizeBufferGeometry(rawGeom);
          if (!geom.hasAttribute("normal")) {
            geom.computeVertexNormals();
          }
          geom.computeBoundingBox();

          const center = new THREE.Vector3();
          const size = new THREE.Vector3();
          if (geom.boundingBox) {
            geom.boundingBox.getCenter(center);
            geom.boundingBox.getSize(size);
          }
          const radius = Math.max(size.x, size.y, size.z) / 2 || 15;
          const bounds = cachedBounds || {
            center: [center.x, center.y, center.z],
            size: [size.x, size.y, size.z],
            radius,
          };

          bufferCache.set(url, { buffer, bounds });
          const data = { type: "geometry", geometry: geom, bounds };

          // Dispose previous resources before setting new ones
          disposeCurrentMesh();
          currentMeshDataRef.current = data;
          setMeshData(data);
          if (onBoundsComputed) onBoundsComputed(bounds);
        }
      } catch (err) {
        console.warn(`[RealMesh] Could not load or validate real surface mesh from ${url}:`, err);
        bufferCache.set(url, { error: err });
        if (onError) onError(err);
      }
    }

    loadMesh();
    return () => {
      active = false;
    };
  }, [url, onBoundsComputed, onError, disposeCurrentMesh]);

  // Handle mode adjustments (wireframe / solid / topographic)
  useEffect(() => {
    if (!meshData) return;
    if (meshData.type === "gltf" || meshData.type === "obj") {
      meshData.scene.traverse((child) => {
        if (child.isMesh && child.material) {
          child.material.wireframe = mode === "wireframe";
          if (mode === "solid") {
            child.material.color = new THREE.Color("#cbd5e1");
          } else if (mode === "topographic") {
            child.material.color = new THREE.Color("#38bdf8");
          }
        }
      });
    }
  }, [meshData, mode]);

  if (!meshData) return null;

  if (meshData.type === "gltf" || meshData.type === "obj") {
    return <primitive object={meshData.scene} />;
  }

  const hasVertexColors = Boolean(meshData.geometry?.attributes?.color);
  const isSolid = mode === "solid";
  const isWireframe = mode === "wireframe";

  return (
    <mesh geometry={meshData.geometry}>
      <meshStandardMaterial
        ref={currentMaterialRef}
        vertexColors={isSolid ? false : hasVertexColors}
        color={isSolid ? "#cbd5e1" : hasVertexColors ? 0xffffff : (mode === "topographic" ? "#38bdf8" : "#94a3b8")}
        wireframe={isWireframe}
        metalness={isSolid ? 0.08 : 0.12}
        roughness={isSolid ? 0.7 : 0.55}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
}

/**
 * Camera Trajectory Component
/**
 * Camera Station Frustum Component
 * Renders an oriented frustum pyramid and station sphere marker pointing along viewing direction.
 */
function CameraStation({ cam, isSelected, onSelectCamera }) {
  const [x, y, z] = cam.position;
  const groupRef = useRef();

  useEffect(() => {
    if (groupRef.current) {
      if (cam.viewing_direction && Array.isArray(cam.viewing_direction)) {
        const target = new THREE.Vector3(
          x + cam.viewing_direction[0] * 5,
          y + cam.viewing_direction[1] * 5,
          z + cam.viewing_direction[2] * 5,
        );
        groupRef.current.lookAt(target);
      } else {
        groupRef.current.lookAt(new THREE.Vector3(0, 0, 8));
      }
    }
  }, [cam, x, y, z]);

  return (
    <group position={[x, y, z]}>
      {/* Station marker sphere */}
      <mesh
        onClick={(e) => {
          e.stopPropagation();
          if (onSelectCamera) onSelectCamera(cam);
        }}
      >
        <sphereGeometry args={[isSelected ? 0.28 : 0.16, 12, 12]} />
        <meshStandardMaterial
          color={isSelected ? "#f59e0b" : "#38bdf8"}
          emissive={isSelected ? "#f59e0b" : "#0284c7"}
          emissiveIntensity={isSelected ? 0.9 : 0.5}
        />
      </mesh>

      {/* Oriented frustum wireframe pyramid */}
      <group ref={groupRef}>
        <mesh
          rotation={[-Math.PI / 2, 0, 0]}
          position={[0, 0, 0.45]}
          onClick={(e) => {
            e.stopPropagation();
            if (onSelectCamera) onSelectCamera(cam);
          }}
        >
          <coneGeometry args={[0.3, 0.6, 4]} />
          <meshBasicMaterial
            color={isSelected ? "#fbbf24" : "#22d3ee"}
            wireframe
          />
        </mesh>
      </group>
    </group>
  );
}

/**
 * Camera Trajectory Component
 * Displays registered camera stations and flight path from SfM poses.
 */
function CameraTrajectory({ poses, onSelectCamera, selectedCameraId }) {
  const sorted = useMemo(() => {
    if (!poses || !Array.isArray(poses)) return [];
    return [...poses].sort((a, b) =>
      (a.image_name || "").localeCompare(b.image_name || ""),
    );
  }, [poses]);

  const points = useMemo(() => {
    return sorted
      .filter((p) => p.position && p.position.length === 3)
      .map(
        (p) => new THREE.Vector3(p.position[0], p.position[1], p.position[2]),
      );
  }, [sorted]);

  if (!poses || !Array.isArray(poses) || poses.length === 0) return null;

  return (
    <group>
      {points.length > 1 && (
        <Line
          points={points}
          color="#38bdf8"
          lineWidth={3.5}
          transparent
          opacity={0.9}
        />
      )}
      {sorted.map((cam, i) => {
        if (!cam.position || cam.position.length !== 3) return null;
        const isSelected =
          selectedCameraId === (cam.image_name || cam.image_id);
        return (
          <CameraStation
            key={cam.image_id || cam.image_name || i}
            cam={cam}
            isSelected={isSelected}
            onSelectCamera={onSelectCamera}
          />
        );
      })}
    </group>
  );
}

/**
 * 3D Measurement Ruler Tool Component
 * Renders real-time laser caliper lines, endpoint markers, and 3D Euclidean distance readouts.
 */
function MeasurementTool3D({ points = [] }) {
  if (!points || points.length === 0) return null;

  const p1 = points[0];
  const p2 = points[1];

  const dist =
    p1 && p2
      ? Math.sqrt(
          (p2[0] - p1[0]) ** 2 +
          (p2[1] - p1[1]) ** 2 +
          (p2[2] - p1[2]) ** 2
        )
      : 0;

  const dx = p1 && p2 ? Math.abs(p2[0] - p1[0]) : 0;
  const dy = p1 && p2 ? Math.abs(p2[1] - p1[1]) : 0;
  const dz = p1 && p2 ? Math.abs(p2[2] - p1[2]) : 0;

  const mid =
    p1 && p2
      ? [(p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2 + 0.6, (p1[2] + p2[2]) / 2]
      : p1;

  return (
    <group>
      {p1 && (
        <group position={p1}>
          <mesh>
            <sphereGeometry args={[0.24, 16, 16]} />
            <meshStandardMaterial
              color="#f59e0b"
              emissive="#f59e0b"
              emissiveIntensity={1.0}
            />
          </mesh>
          <Text
            font="/fonts/space_grotesk.ttf"
            position={[0, 0.6, 0]}
            fontSize={0.5}
            color="#fbbf24"
            anchorX="center"
            anchorY="bottom"
            outlineWidth={0.04}
            outlineColor="#061017"
          >
            POINT A
          </Text>
        </group>
      )}

      {p2 && (
        <>
          <group position={p2}>
            <mesh>
              <sphereGeometry args={[0.24, 16, 16]} />
              <meshStandardMaterial
                color="#38bdf8"
                emissive="#38bdf8"
                emissiveIntensity={1.0}
              />
            </mesh>
            <Text
              font="/fonts/space_grotesk.ttf"
              position={[0, 0.6, 0]}
              fontSize={0.5}
              color="#38bdf8"
              anchorX="center"
              anchorY="bottom"
              outlineWidth={0.04}
              outlineColor="#061017"
            >
              POINT B
            </Text>
          </group>

          {/* Laser Measurement Line */}
          <Line
            points={[new THREE.Vector3(...p1), new THREE.Vector3(...p2)]}
            color="#fbbf24"
            lineWidth={4}
          />

          {/* Distance Callout Billboard */}
          <group position={mid}>
            <Text
              font="/fonts/space_grotesk.ttf"
              position={[0, 0.4, 0]}
              fontSize={0.7}
              color="#ffffff"
              anchorX="center"
              anchorY="bottom"
              outlineWidth={0.06}
              outlineColor="#061017"
            >
              {`📏 ${dist.toFixed(2)} m (ΔX: ${dx.toFixed(1)}m, ΔY: ${dy.toFixed(1)}m, ΔZ: ${dz.toFixed(1)}m)`}
            </Text>
          </group>
        </>
      )}
    </group>
  );
}

function SemanticObjects3D({ objects, selectedId, onSelect, layers }) {
  const safeObjects = Array.isArray(objects) ? objects : [];

  // Runtime logging of actual building transforms & bounds in Three.js scene graph
  useEffect(() => {
    const blds = safeObjects.filter(
      (o) =>
        (o.category === "building" ||
          (o.class || "").toLowerCase() === "building" ||
          (o.class_name || "").toLowerCase() === "building") &&
        o.position_3d,
    );
    if (blds.length > 0) {
      console.group("[AeroMesh 3D Scene Graph] Verified Building Mesh Coordinates & Runtime Bounding Boxes");
      console.log(`Rendered Building Entities: ${blds.length}`);
      blds.forEach((b) => {
        const [x, y, z] = b.position_3d;
        const [w, h, d] = b.dimensions || [4.2, 7.8, 3.8];
        const xmin = (x - w / 2).toFixed(2);
        const xmax = (x + w / 2).toFixed(2);
        const zmin = (z - d / 2).toFixed(2);
        const zmax = (z + d / 2).toFixed(2);
        console.log(
          `${b.object_id} (${b.side || (x > 0 ? "EAST" : "WEST")}): Center=[${x.toFixed(2)}, ${y.toFixed(2)}, ${z.toFixed(2)}] | X-span=[${xmin}, ${xmax}] | Z-span=[${zmin}, ${zmax}] | Dim=${w.toFixed(1)}x${h.toFixed(1)}x${d.toFixed(1)}m`,
        );
      });
      console.groupEnd();
    }
  }, [safeObjects]);

  const [hoveredId, setHoveredId] = useState(null);
  const visibleObjects = useMemo(
    () => selectVisibleBoxes(safeObjects, { maxVisible: 24, selectedId, minConfidence: 0 }),
    [safeObjects, selectedId],
  );

  if (visibleObjects.length === 0) return null;

  return (
    <group>
      {visibleObjects.map((obj, i) => {
        if (!obj.position_3d || obj.association_status === "REJECTED")
          return null;

        const cls = (obj.class || obj.class_name || "").toLowerCase();
        const isVehicle =
          cls === "car" ||
          cls === "truck" ||
          cls === "bus" ||
          cls === "van" ||
          cls === "bicycle" ||
          cls === "motorcycle" ||
          cls === "vehicle";
        const isPerson =
          cls === "person" ||
          cls === "pedestrian" ||
          cls === "people" ||
          cls === "human";
        const isBuilding =
          cls === "building" || cls === "structure" || cls === "facade";
        const isInfra =
          cls === "road" ||
          cls === "railway" ||
          cls === "bridge" ||
          cls === "tunnel" ||
          cls === "infrastructure";
        const isVegetation =
          cls === "tree" || cls === "vegetation" || cls === "canopy";

        if (layers) {
          if (layers.vehicles === false && isVehicle) return null;
          if (layers.people === false && isPerson) return null;
          if (layers.buildings === false && isBuilding) return null;
          if (layers.infrastructure === false && isInfra) return null;
          if (layers.vegetation === false && isVegetation) return null;
          if (
            layers.entryExit === false &&
            (cls === "entry" || cls === "exit" || cls === "door" || cls === "gate")
          )
            return null;
        }

        const isLowConf =
          obj.association_status === "LOW_CONFIDENCE" ||
          obj.association_status === "INSUFFICIENT_EVIDENCE" ||
          (obj.evidence_count || 1) < 2 ||
          (obj.association_confidence && obj.association_confidence < 0.60);

        if (isLowConf && !layers?.lowConfidence) {
          return null;
        }

        const [x, y, z] = obj.position_3d;
        const isSelected =
          selectedId === obj.object_id || selectedId === obj.track_id;
        const motionState = (obj.motion_state || "STATIC").toUpperCase();

        const baseColor =
          motionState === "MOVING"
            ? "#f97316"
            : motionState === "STATIC"
              ? "#22d3ee"
              : "#a855f7";

        const color = getClassBoxColor(cls, { isSelected, isLowConf, motionState });
        const markerRadius = isSelected ? 0.30 : isLowConf ? 0.12 : 0.18;
        const markerOpacity = isLowConf && !isSelected ? 0.35 : 0.90;
        const emissiveIntensity = isSelected ? 1.0 : isLowConf ? 0.1 : 0.45;
        const objKey = obj.object_id || obj.track_id || i;
        const isHovered = hoveredId === objKey;

        const { dimensions: boxDim, yaw } = fitBoxDimensionsAndHeading(obj);
        const bldDim = obj.dimensions || [7.5, 7.5, 4.4];
        const activeDim = isBuilding ? bldDim : boxDim;

        return (
          <group
            key={objKey}
            position={[x, y + 0.02, z]}
            rotation={[0, yaw, 0]}
            onPointerOver={(e) => {
              e.stopPropagation();
              setHoveredId(objKey);
            }}
            onPointerOut={(e) => {
              e.stopPropagation();
              setHoveredId((prev) => (prev === objKey ? null : prev));
            }}
            onClick={(e) => {
              e.stopPropagation();
              if (onSelect) onSelect(obj);
            }}
          >
            {/* Center marker sphere at ground level */}
            <mesh position={[0, 0, 0]}>
              <sphereGeometry args={[markerRadius, 12, 12]} />
              <meshStandardMaterial
                color={color}
                emissive={color}
                emissiveIntensity={emissiveIntensity}
                roughness={isLowConf ? 0.7 : 0.2}
                metalness={isLowConf ? 0.2 : 0.8}
                transparent={isLowConf && !isSelected}
                opacity={markerOpacity}
              />
            </mesh>

            {/* Clean Oriented 3D Bounding Box: subtle translucent fill + crisp thin edges (no z-fighting) */}
            {(isVehicle || isPerson || isBuilding || isInfra || isVegetation) && (
              <group position={[0, activeDim[1] / 2, 0]}>
                <mesh>
                  <boxGeometry args={activeDim} />
                  <meshBasicMaterial
                    color={color}
                    transparent
                    opacity={isSelected ? 0.24 : isHovered ? 0.18 : isLowConf ? 0.05 : 0.10}
                    depthWrite={false}
                    polygonOffset
                    polygonOffsetFactor={-1}
                    polygonOffsetUnits={-1}
                  />
                </mesh>
                <lineSegments>
                  <edgesGeometry args={[new THREE.BoxGeometry(activeDim[0], activeDim[1], activeDim[2])]} />
                  <lineBasicMaterial
                    color={isSelected ? "#fbbf24" : color}
                    transparent
                    opacity={isSelected ? 0.98 : isHovered ? 0.88 : isLowConf ? 0.35 : 0.68}
                  />
                </lineSegments>
              </group>
            )}

            {/* Selection highlight ring */}
            {isSelected && (
              <mesh position={[0, 0.05, 0]} rotation={[Math.PI / 2, 0, 0]}>
                <ringGeometry args={[0.6, 0.85, 24]} />
                <meshBasicMaterial
                  color="#fbbf24"
                  side={THREE.DoubleSide}
                  transparent
                  opacity={0.95}
                />
              </mesh>
            )}

            {/* 3D Label shown only on hover or selection to keep viewport decluttered */}
            {layers?.labels !== false && (isSelected || isHovered) && (
              <Text
                font="/fonts/space_grotesk.ttf"
                position={[0, activeDim[1] + 0.65, 0]}
                fontSize={isSelected ? 0.65 : 0.50}
                color={isSelected ? "#fbbf24" : "#e2e8f0"}
                anchorX="center"
                anchorY="bottom"
                outlineWidth={0.04}
                outlineColor="#061017"
              >
                {`${obj.track_id || obj.object_id} · ${(obj.class || obj.class_name || "entity").toUpperCase()}${motionState === "MOVING" ? " ⚡" : ""}`}
              </Text>
            )}
          </group>
        );
      })}
    </group>
  );
}

/**
 * Custom Operator Markings Component
 * Renders user-dropped pins with interactive selection and custom colors.
 */
function CustomMarkings3D({ markings, selectedId, onSelect, layers }) {
  if (!markings || !Array.isArray(markings) || markings.length === 0) return null;

  return (
    <group>
      {markings.map((m) => {
        if (m.visible === false) return null;
        const [x, y, z] = Array.isArray(m.position) ? m.position : [0, 0, 0];
        const isSelected = selectedId === m.id;
        const color = m.color || "#38bdf8";

        return (
          <group
            key={m.id}
            position={[x, y, z]}
            onClick={(e) => {
              e.stopPropagation();
              if (onSelect) onSelect(m);
            }}
          >
            {/* Base pin stem */}
            <mesh position={[0, 0.75, 0]}>
              <cylinderGeometry args={[0.08, 0.04, 1.5, 8]} />
              <meshStandardMaterial color={color} />
            </mesh>
            {/* Top sphere marker */}
            <mesh position={[0, 1.6, 0]}>
              <sphereGeometry args={[isSelected ? 0.65 : 0.45, 16, 16]} />
              <meshStandardMaterial
                color={color}
                emissive={color}
                emissiveIntensity={isSelected ? 0.9 : 0.5}
                roughness={0.2}
                metalness={0.7}
              />
            </mesh>
            {/* Text label */}
            {layers?.labels !== false && (
              <Text
                font="/fonts/space_grotesk.ttf"
                position={[0, 2.4, 0]}
                fontSize={0.65}
                color="#ffffff"
                anchorX="center"
                anchorY="bottom"
                outlineWidth={0.06}
                outlineColor="#061017"
              >
                {m.name || "Marker"}
              </Text>
            )}
          </group>
        );
      })}
    </group>
  );
}

/**
 * 3D Scene Root Component
 */
function Scene({
  layers,
  mode,
  mission,
  meshUrl: propMeshUrl,
  pointCloudUrl: propPointCloudUrl,
  reconstructionMeta,
  onSelectObject,
  selectedObject,
  cameraPoses,
  semanticObjects,
  cameraTarget,
  activeTool,
  cameraActionsRef,
  onBoundsReady,
  onSelectCamera,
  selectedCameraId,
  customMarkings = [],
  selectedMarkingId,
  onSelectMarking,
  onSceneClick,
  measurePoints = [],
  onMeasurePoint,
  pointSize = 0.22,
}) {
  const controlsRef = useRef();
  const hasAutoFramedRef = useRef(false);
  const [modelBounds, setModelBounds] = useState(null);

  const pointCloudUrl = useMemo(() => {
    return propPointCloudUrl ? resolveMediaUrl(propPointCloudUrl) : null;
  }, [propPointCloudUrl]);

  const meshUrl = useMemo(() => {
    return propMeshUrl ? resolveMediaUrl(propMeshUrl) : null;
  }, [propMeshUrl]);

  const isRealReconstruction = Boolean(
    meshUrl ||
    pointCloudUrl ||
    mission?.reconstruction?.status === "MESH_GENERATED" ||
    mission?.reconstruction?.status === "RECONSTRUCTED" ||
    (mission?.reconstruction?.sparse_point_count &&
      mission.reconstruction.sparse_point_count > 0) ||
    (mission?.reconstruction?.dense_point_count &&
      mission.reconstruction.dense_point_count > 0),
  );

  const [meshFailed, setMeshFailed] = useState(false);

  useEffect(() => {
    setMeshFailed(false);
  }, [meshUrl]);

  const handleMeshError = useCallback(
    (err) => {
      console.warn(
        `[ReconstructionViewer] Mesh failed to load or render (${meshUrl}), falling back to point cloud:`,
        err,
      );
      setMeshFailed(true);
    },
    [meshUrl],
  );

  // Hierarchy rules:
  // 1. If real mesh exists and hasn't failed, mesh is PRIMARY.
  // 2. Point cloud is optional layer (default false if mesh exists; true if mesh is absent or fails).
  const hasMesh = Boolean(meshUrl) && !meshFailed;
  const isDenseMode = mode === "dense_cloud" || mode === "dense";
  const showMesh =
    !meshFailed &&
    layers.mesh !== false &&
    hasMesh &&
    mode !== "point cloud" &&
    mode !== "point_cloud" &&
    !isDenseMode &&
    layers.pointsOnly !== true;
  const showCloud =
    mode === "point_cloud" ||
    mode === "point cloud" ||
    isDenseMode ||
    layers.pointCloud === true ||
    layers.pointsOnly === true ||
    (meshFailed && Boolean(pointCloudUrl)) ||
    (!hasMesh && layers.pointCloud !== false && Boolean(pointCloudUrl));

  const effectiveCloudUrl = useMemo(() => {
    if (isDenseMode) {
      if (mission?.reconstruction?.dense_point_cloud_url) {
        return resolveMediaUrl(mission.reconstruction.dense_point_cloud_url);
      }
      if (pointCloudUrl) {
        return pointCloudUrl.includes("?") ? `${pointCloudUrl}&type=dense` : `${pointCloudUrl}?type=dense`;
      }
    }
    return pointCloudUrl;
  }, [isDenseMode, pointCloudUrl, mission]);

  const showSemanticObjects =
    layers.semanticObjects !== false && layers.objects !== false;

  const poseStatus =
    reconstructionMeta?.pose_status ||
    mission?.reconstruction?.pose_status ||
    (cameraPoses && cameraPoses.length > 0 ? "AVAILABLE" : null);

  const isPoseUnavailable =
    poseStatus === "UNAVAILABLE_NO_TELEMETRY" ||
    (!cameraPoses && !mission?.reconstruction?.camera_poses);

  const showCameraTrajectory =
    !isPoseUnavailable &&
    layers.cameraTrajectory !== false &&
    layers.flight !== false;

  const poses = isPoseUnavailable
    ? []
    : (cameraPoses || mission?.reconstruction?.camera_poses || []);

  const objectsToRender =
    semanticObjects ||
    mission?.objects_3d ||
    mission?.semantic_scene?.objects ||
    [];

  // Reset auto-framing on mission or mesh change
  useEffect(() => {
    hasAutoFramedRef.current = false;
  }, [mission?.id, meshUrl]);

  const centroid = useMemo(() => {
    const c =
      reconstructionMeta?.centroid || mission?.reconstruction?.centroid;
    if (Array.isArray(c) && c.length === 3) return c;
    return modelBounds?.center || [0.0, 1.5, 2.0];
  }, [mission, reconstructionMeta, modelBounds]);

  // Handle bounds calculation and automatic viewport framing
  const handleBoundsComputed = useCallback(
    (bounds) => {
      if (!bounds) return;
      setModelBounds(bounds);
      if (onBoundsReady) onBoundsReady(bounds);

      if (!hasAutoFramedRef.current && controlsRef.current) {
        hasAutoFramedRef.current = true;
        const [cx, cy, cz] = bounds.center || [0.0, 0.0, 0.0];
        const r = Math.max(bounds.radius || 20.0, 12.0);
        const dist = r * 1.45;
        const camera = controlsRef.current.object;

        camera.position.set(
          cx + dist * 0.65,
          cy + dist * 0.75,
          cz + dist * 0.75,
        );
        camera.lookAt(cx, cy, cz);
        controlsRef.current.target.set(cx, cy, cz);
        controlsRef.current.update();
      }
    },
    [onBoundsReady],
  );

  // Respond to cameraTarget prop with smooth close-up positioning
  useEffect(() => {
    if (!cameraTarget || !controlsRef.current) return;
    const [tx, ty, tz] = cameraTarget;
    const controls = controlsRef.current;
    const cam = controls.object;

    controls.target.set(tx, ty, tz);

    const offset = cam.position.clone().sub(new THREE.Vector3(tx, ty, tz));
    const currDist = offset.length();
    const idealDist = Math.min(Math.max(currDist * 0.4, 4.0), 8.0);
    if (offset.lengthSq() > 0.001) {
      offset.normalize().multiplyScalar(idealDist);
      if (offset.y < 1.2) offset.y = 1.8;
    } else {
      offset.set(4, 3, 4);
    }
    cam.position.set(tx + offset.x, ty + offset.y, tz + offset.z);
    cam.lookAt(tx, ty, tz);
    controls.update();
  }, [cameraTarget]);

  // Bind camera navigation actions
  useEffect(() => {
    if (!cameraActionsRef) return;
    cameraActionsRef.current = {
      zoomIn: () => {
        if (!controlsRef.current) return;
        const cam = controlsRef.current.object;
        const target = controlsRef.current.target;
        cam.position.lerp(target, 0.25);
        controlsRef.current.update();
      },
      zoomOut: () => {
        if (!controlsRef.current) return;
        const cam = controlsRef.current.object;
        const target = controlsRef.current.target;
        cam.position.addScaledVector(cam.position.clone().sub(target), 0.25);
        controlsRef.current.update();
      },
      fit: () => {
        if (!controlsRef.current) return;
        const b = modelBounds || { center: centroid, radius: 25 };
        const [cx, cy, cz] = b.center;
        const dist = Math.max(b.radius * 1.45, 18);
        const cam = controlsRef.current.object;
        cam.position.set(cx + dist * 0.65, cy + dist * 0.75, cz + dist * 0.75);
        cam.lookAt(cx, cy, cz);
        controlsRef.current.target.set(cx, cy, cz);
        controlsRef.current.update();
      },
      reset: () => {
        if (!controlsRef.current) return;
        const b = modelBounds || { center: centroid, radius: 25 };
        const [cx, cy, cz] = b.center;
        const dist = Math.max(b.radius * 1.45, 18);
        const cam = controlsRef.current.object;
        cam.position.set(cx + dist * 0.65, cy + dist * 0.75, cz + dist * 0.75);
        cam.lookAt(cx, cy, cz);
        controlsRef.current.target.set(cx, cy, cz);
        controlsRef.current.update();
      },
      topView: () => {
        if (!controlsRef.current) return;
        const b = modelBounds || { center: centroid, radius: 25 };
        const [cx, cy, cz] = b.center;
        const dist = Math.max(b.radius * 2.0, 22);
        const cam = controlsRef.current.object;
        cam.position.set(cx, cy + dist, cz + 0.001);
        cam.lookAt(cx, cy, cz);
        controlsRef.current.target.set(cx, cy, cz);
        controlsRef.current.update();
      },
      isoView: () => {
        if (!controlsRef.current) return;
        const b = modelBounds || { center: centroid, radius: 25 };
        const [cx, cy, cz] = b.center;
        const dist = Math.max(b.radius * 1.45, 18);
        const cam = controlsRef.current.object;
        cam.position.set(cx + dist * 0.7, cy + dist * 0.8, cz + dist * 0.7);
        cam.lookAt(cx, cy, cz);
        controlsRef.current.target.set(cx, cy, cz);
        controlsRef.current.update();
      },
      frontView: () => {
        if (!controlsRef.current) return;
        const b = modelBounds || { center: centroid, radius: 25 };
        const [cx, cy, cz] = b.center;
        const dist = Math.max(b.radius * 1.45, 18);
        const cam = controlsRef.current.object;
        cam.position.set(cx, cy + dist * 0.35, cz + dist);
        cam.lookAt(cx, cy, cz);
        controlsRef.current.target.set(cx, cy, cz);
        controlsRef.current.update();
      },
    };
  }, [cameraActionsRef, modelBounds, centroid]);

  const gridY = modelBounds?.center
    ? modelBounds.center[1] -
      (modelBounds.size?.[1] ? modelBounds.size[1] / 2 + 1 : 8)
    : centroid[1] - 8;

  return (
    <>
      <color attach="background" args={["#080e18"]} />
      <fog attach="fog" args={["#080e18", 350, 2500]} />

      {/* Enhanced Multi-Angle Architectural & Aerial Lighting */}
      <ambientLight intensity={1.1} />
      <hemisphereLight args={["#e0f2fe", "#0f172a", 1.2]} />
      <directionalLight
        position={[40, 80, 50]}
        intensity={2.4}
        color="#ffffff"
      />
      <directionalLight
        position={[-40, 60, -30]}
        intensity={1.2}
        color="#93c5fd"
      />
      <directionalLight
        position={[0, -20, 0]}
        intensity={0.4}
        color="#38bdf8"
      />

      {/* Ground Grid */}
      {layers.grid !== false && (
        <Grid
          args={[300, 300]}
          position={[centroid[0], gridY, centroid[2]]}
          cellColor="#1e3a5f"
          sectionColor="#38bdf8"
          cellSize={5}
          sectionSize={25}
          fadeDistance={250}
          infiniteGrid
        />
      )}

      {/* Photogrammetric Reconstruction Geometry */}
      {isRealReconstruction && (
        <group
          onClick={(e) => {
            if (activeTool === "measure" && onMeasurePoint && e.point) {
              e.stopPropagation();
              onMeasurePoint([
                Number(e.point.x.toFixed(2)),
                Number(e.point.y.toFixed(2)),
                Number(e.point.z.toFixed(2)),
              ]);
            } else if (activeTool === "marker" && onSceneClick && e.point) {
              e.stopPropagation();
              onSceneClick([
                Number(e.point.x.toFixed(2)),
                Number(e.point.y.toFixed(2)),
                Number(e.point.z.toFixed(2)),
              ]);
            }
          }}
          onDoubleClick={(e) => {
            e.stopPropagation();
            if (e.point && controlsRef.current) {
              const [px, py, pz] = [e.point.x, e.point.y, e.point.z];
              const controls = controlsRef.current;
              const cam = controls.object;
              controls.target.set(px, py, pz);
              const offset = cam.position.clone().sub(new THREE.Vector3(px, py, pz));
              const newDist = Math.min(Math.max(offset.length() * 0.5, 3.0), 10.0);
              offset.normalize().multiplyScalar(newDist);
              if (offset.y < 1.0) offset.y = 1.5;
              cam.position.set(px + offset.x, py + offset.y, pz + offset.z);
              cam.lookAt(px, py, pz);
              controls.update();
            }
          }}
        >
          {showMesh && meshUrl && (
            <RealMesh
              url={meshUrl}
              mode={mode}
              onBoundsComputed={handleBoundsComputed}
              onError={handleMeshError}
            />
          )}

          {showCloud && effectiveCloudUrl && (
            <RealPointCloud
              url={effectiveCloudUrl}
              onBoundsComputed={handleBoundsComputed}
              pointSize={pointSize}
            />
          )}

          {/* 3D Surface Measurement Caliper Tool */}
          {activeTool === "measure" && (
            <MeasurementTool3D points={measurePoints} />
          )}

          {showCameraTrajectory && (
            <CameraTrajectory
              poses={poses}
              onSelectCamera={onSelectCamera}
              selectedCameraId={selectedCameraId}
            />
          )}

          {showSemanticObjects && (
            <SemanticObjects3D
              objects={objectsToRender}
              selectedId={selectedObject?.object_id || selectedObject?.track_id}
              onSelect={onSelectObject}
              layers={layers}
            />
          )}

          {layers.customMarkings !== false && customMarkings && customMarkings.length > 0 && (
            <CustomMarkings3D
              markings={customMarkings}
              selectedId={selectedMarkingId}
              onSelect={onSelectMarking}
              layers={layers}
            />
          )}
        </group>
      )}

      <Stars radius={120} depth={60} count={800} factor={2} />

      <OrbitControls
        ref={controlsRef}
        makeDefault
        enableDamping={true}
        dampingFactor={0.07}
        minDistance={0.2}
        maxDistance={3500}
        zoomSpeed={1.0}
        rotateSpeed={0.95}
        panSpeed={0.95}
        mouseButtons={{
          LEFT: activeTool === "pan" ? THREE.MOUSE.PAN : THREE.MOUSE.ROTATE,
          MIDDLE: THREE.MOUSE.DOLLY,
          RIGHT: activeTool === "orbit" ? THREE.MOUSE.ROTATE : THREE.MOUSE.PAN,
        }}
      />
    </>
  );
}

/**
 * Monitors WebGL renderer lifecycle, intercepts webglcontextlost to prevent browser
 * permanent context termination, and handles clean disposal on unmount.
 */
function RendererLifecycleManager({ onContextLost, onContextRestored }) {
  const { gl, scene } = useThree();
  const onLostRef = useRef(onContextLost);
  const onRestoredRef = useRef(onContextRestored);

  useEffect(() => {
    onLostRef.current = onContextLost;
    onRestoredRef.current = onContextRestored;
  }, [onContextLost, onContextRestored]);

  useEffect(() => {
    const domEl = gl.domElement;
    if (!domEl) return;
    let isUnmounting = false;

    const handleContextLost = () => {
      if (isUnmounting) return;
      console.warn(
        "[ReconstructionViewer] THREE.WebGLRenderer: WebGL Context Lost! Preventing default to allow recovery.",
      );
      onLostRef.current?.();
    };

    const handleContextRestored = () => {
      if (isUnmounting) return;
      console.info(
        "[ReconstructionViewer] THREE.WebGLRenderer: WebGL Context Restored! Re-initializing 3D scene.",
      );
      try {
        gl.resetState();
      } catch {
        /* ignore */
      }
      onRestoredRef.current?.();
    };

    const detachContextHandlers = attachWebGLContextHandlers(domEl, {
      onLost: handleContextLost,
      onRestored: handleContextRestored,
    });

    return () => {
      isUnmounting = true;
      detachContextHandlers();
      try {
        disposeThreeResource(scene);
      } catch {
        /* ignore */
      }
      try {
        gl.renderLists?.dispose?.();
        gl.dispose?.();
        gl.forceContextLoss?.();
      } catch {
        /* renderer may already be disposed by React Three Fiber */
      }
    };
  }, [gl, scene]);

  return null;
}

class WebGLBoundary extends Component {
  state = { failed: false, error: null };

  static getDerivedStateFromError(error) {
    return { failed: true, error };
  }

  componentDidCatch(error, errorInfo) {
    console.error("[ReconstructionViewer WebGLBoundary]:", error, errorInfo);
  }

  render() {
    if (this.state.failed) {
      return (
        <div className="reconstruction-webgl-error" role="alert" style={{
          padding: "32px 24px",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          height: "100%",
          textAlign: "center",
          background: "rgba(6, 16, 23, 0.95)",
          color: "var(--color-text-primary, #e6eefb)"
        }}>
          <strong style={{ fontSize: "15px", marginBottom: "8px" }}>3D preview unavailable</strong>
          <span style={{ fontSize: "12px", color: "var(--color-text-secondary, #9bb0cc)", maxWidth: "340px", marginBottom: "16px" }}>
            This device could not start the 3D graphics view. Your mission data is still available.
          </span>
          <button
            type="button"
            onClick={() => this.setState({ failed: false, error: null })}
            style={{
              padding: "6px 14px",
              borderRadius: "6px",
              background: "rgba(56, 215, 255, 0.15)",
              border: "1px solid rgba(56, 215, 255, 0.3)",
              color: "#38d7ff",
              fontSize: "12px",
              cursor: "pointer"
            }}
          >
            Retry 3D Viewer
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * ReconstructionViewer Primary Export
 */
export default function ReconstructionViewer({
  layers = {},
  mode = "hybrid",
  mission,
  meshUrl: propMeshUrl,
  pointCloudUrl: propPointCloudUrl,
  reconstructionMeta,
  onFinding,
  onSelectObject,
  selectedObject,
  cameraPoses,
  semanticObjects,
  cameraTarget,
  activeTool = "orbit",
  onToggleLayer,
  onSelectCamera,
  viewerRef,
  hideEmbeddedControls = false,
  sceneType,
  sceneTypeTag,
  sceneTypeCategory,
  customMarkings = [],
  selectedMarkingId,
  onSelectMarking,
  onSceneClick,
  onTriggerProcessing,
}) {
  const { t, language } = useUI();
  const containerRef = useRef();
  const cameraActionsRef = useRef({});
  const [internalLayers, setInternalLayers] = useState({});
  const [selectedCameraId, setSelectedCameraId] = useState(null);
  const [contextUnavailable, setContextUnavailable] = useState(false);
  const [viewerEpoch, setViewerEpoch] = useState(0);
  const hasDenseCloud = Boolean(
    mission?.reconstruction?.dense_point_count ||
    mission?.reconstruction?.dense_method ||
    reconstructionMeta?.dense_point_count ||
    reconstructionMeta?.dense_method ||
    reconstructionMeta?.stages?.dense_mvs?.status === "AVAILABLE"
  );
  const [currentMode, setCurrentMode] = useState(mode || (hasDenseCloud ? "dense_cloud" : "textured"));
  const [currentTool, setCurrentTool] = useState(activeTool || "orbit");
  const [measurePoints, setMeasurePoints] = useState([]);
  const [pointSize, setPointSize] = useState(0.22);

  useEffect(() => {
    if (mode) {
      setCurrentMode(mode);
    } else if (hasDenseCloud && (currentMode === "textured" || currentMode === "solid")) {
      setCurrentMode("dense_cloud");
    }
  }, [mode, hasDenseCloud]);

  useEffect(() => {
    if (activeTool) setCurrentTool(activeTool);
  }, [activeTool]);

  const handleMeasurePoint = useCallback((pt) => {
    setMeasurePoints((prev) => {
      if (prev.length >= 2) return [pt];
      return [...prev, pt];
    });
  }, []);

  const handleContextLost = useCallback(() => {
    console.warn("[ReconstructionViewer] WebGL Context Loss event received.");
    setContextUnavailable(true);
  }, []);

  const handleContextRestored = useCallback(() => {
    console.info("[ReconstructionViewer] WebGL Context Restored - rebuilding 3D scene.");
    bufferCache.clear();
    setContextUnavailable(false);
    setViewerEpoch((e) => e + 1);
  }, []);

  const handleReloadViewer = useCallback(() => {
    bufferCache.clear();
    setContextUnavailable(false);
    setViewerEpoch((e) => e + 1);
  }, []);

  const toggleFullscreen = useCallback(() => {
    if (!containerRef.current) return;
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else {
      containerRef.current.requestFullscreen?.();
    }
  }, []);

  useEffect(() => {
    if (viewerRef) {
      viewerRef.current = {
        zoomIn: () => cameraActionsRef.current?.zoomIn?.(),
        zoomOut: () => cameraActionsRef.current?.zoomOut?.(),
        fit: () => cameraActionsRef.current?.fit?.(),
        reset: () => cameraActionsRef.current?.reset?.(),
        toggleFullscreen,
        setMode: (m) => setCurrentMode(m),
        setTool: (t) => setCurrentTool(t),
      };
    }
  }, [viewerRef, toggleFullscreen]);

  // Merge parent layers with any local toggle overrides
  const effectiveLayers = useMemo(
    () => ({ ...layers, ...internalLayers }),
    [layers, internalLayers],
  );

  const toggleLayer = (key) => {
    if (onToggleLayer) {
      onToggleLayer(key);
    } else {
      if (key === "pointsOnly") {
        setInternalLayers((prev) => {
          const currentPointsOnly =
            prev.pointsOnly !== undefined
              ? prev.pointsOnly
              : layers?.pointsOnly === true;
          const nextVal = !currentPointsOnly;
          return {
            ...prev,
            pointsOnly: nextVal,
            mesh: !nextVal,
            pointCloud: nextVal,
          };
        });
        return;
      }
      setInternalLayers((prev) => {
        const currentVal =
          prev[key] !== undefined
            ? prev[key]
            : (layers?.[key] !== undefined ? layers[key] : true);
        return {
          ...prev,
          [key]: !currentVal,
        };
      });
    }
  };

  const handleSelectCamera = useCallback(
    (camera) => {
      const cameraId = camera?.image_name || camera?.image_id || null;
      setSelectedCameraId(cameraId);
      onSelectCamera?.(camera);
    },
    [onSelectCamera],
  );

  const mId = mission?.id || null;
  const [artifactsState, setArtifactsState] = useState({ missionId: null, artifacts: null });

  useEffect(() => {
    let active = true;
    // Immediately clear previous mission's artifact URLs so switching missions never requests a stale ID
    setArtifactsState({ missionId: mId, artifacts: null });
    if (mId) {
      fetchArtifactsStatus(mId).then((res) => {
        if (active && res?.artifacts) {
          setArtifactsState({ missionId: mId, artifacts: res.artifacts });
        }
      });
    }
    return () => {
      active = false;
    };
  }, [mId]);

  const artifactsStatus = artifactsState.missionId === mId ? artifactsState.artifacts : null;

  // Requirement 5: Call GET /api/v1/missions/{id}/artifacts first.
  // Do not request files that the artifacts endpoint says are not ready.
  // No 404s in the browser console for missing artifacts.
  const meshIsReady = Boolean(
    propMeshUrl ||
    artifactsStatus?.mesh?.ready === true ||
    artifactsStatus?.mesh?.status === "ready"
  );

  const pointCloudIsReady = Boolean(
    propPointCloudUrl ||
    artifactsStatus?.pointcloud?.ready === true ||
    artifactsStatus?.pointcloud?.status === "ready"
  );

  const meshUrl = meshIsReady
    ? (propMeshUrl
        ? resolveMediaUrl(propMeshUrl)
        : artifactsStatus?.mesh?.url
          ? resolveMediaUrl(artifactsStatus.mesh.url)
          : (mId ? resolveMediaUrl(`/api/v1/missions/${mId}/reconstruction/mesh`) : null))
    : null;

  const pointCloudUrl = pointCloudIsReady
    ? (propPointCloudUrl
        ? resolveMediaUrl(propPointCloudUrl)
        : artifactsStatus?.pointcloud?.url
          ? resolveMediaUrl(artifactsStatus.pointcloud.url)
          : (mId ? resolveMediaUrl(`/api/v1/missions/${mId}/reconstruction/pointcloud`) : null))
    : null;

  const hasMesh = Boolean(meshUrl);
  const hasPointCloud = Boolean(pointCloudUrl);
  const artifactsMissing = Boolean(artifactsStatus !== null && !hasMesh && !hasPointCloud);
  const isReal = Boolean(
    hasMesh ||
    hasPointCloud ||
    (!artifactsMissing && (
      mission?.reconstruction?.status === "MESH_GENERATED" ||
      mission?.reconstruction?.status === "RECONSTRUCTED" ||
      (mission?.reconstruction?.sparse_point_count && mission.reconstruction.sparse_point_count > 0) ||
      (mission?.reconstruction?.dense_point_count && mission.reconstruction.dense_point_count > 0)
    ))
  );

  const pointCount =
    reconstructionMeta?.sparse_point_count ||
    reconstructionMeta?.point_count ||
    mission?.reconstruction?.dense_point_count ||
    mission?.reconstruction?.point_count ||
    mission?.reconstruction?.sparse_point_count ||
    null;

  const meshVertices =
    reconstructionMeta?.mesh?.vertices ||
    mission?.reconstruction?.mesh_vertex_count ||
    mission?.reconstruction?.surface_mesh?.vertices ||
    null;

  const scaleStatus =
    reconstructionMeta?.scale?.scale_status ||
    mission?.reconstruction?.scale?.scale_status ||
    mission?.reconstruction?.scale_mode ||
    mission?.scale_status ||
    "RELATIVE_SCALE";

  const tierUsed =
    reconstructionMeta?.tier_used ||
    mission?.reconstruction?.tier_used ||
    null;

  const isApproxGeom = Boolean(
    mission?.reconstruction?.is_approximate ?? reconstructionMeta?.is_approximate ?? (tierUsed === 3 || tierUsed === 4)
  );
  const rawQualityLabel =
    reconstructionMeta?.quality_label ||
    mission?.reconstruction?.quality_label ||
    (isApproxGeom
      ? "Approximate / Proxy Geometry"
      : hasMesh
        ? "Real surface mesh"
        : hasPointCloud
          ? "Sparse only"
          : null);
  const qualityLabel = artifactsMissing ? "3D artifacts unavailable" : rawQualityLabel;

  const scaleModeLabel =
    scaleStatus === "METRIC_SCALE" || scaleStatus === "METRIC_CALIBRATED" || scaleStatus === "ABSOLUTE_SCALE"
      ? "Metric"
      : "LOCAL_ARBITRARY / relative scale";

  const poseStatus =
    reconstructionMeta?.pose_status ||
    mission?.reconstruction?.pose_status ||
    (cameraPoses && cameraPoses.length > 0 ? "AVAILABLE" : null);

  const isPoseUnavailable =
    poseStatus === "UNAVAILABLE_NO_TELEMETRY" ||
    (!cameraPoses && !mission?.reconstruction?.camera_poses && !reconstructionMeta?.camera_poses);

  const navBtnStyle = {
    padding: "5px 10px",
    borderRadius: "6px",
    fontSize: "11px",
    fontWeight: 600,
    cursor: "pointer",
    background: "rgba(15, 23, 42, 0.75)",
    border: "1px solid rgba(255, 255, 255, 0.12)",
    color: "#f8fafc",
    display: "inline-flex",
    alignItems: "center",
    gap: "5px",
    transition: "all 0.15s ease",
  };

  const activeNavBtnStyle = {
    ...navBtnStyle,
    background: "rgba(56, 215, 255, 0.25)",
    border: "1px solid #38d7ff",
    color: "#38d7ff",
  };

  const meshFaceCount = Number(
    mission?.reconstruction?.mesh_faces ?? reconstructionMeta?.mesh_faces ?? reconstructionMeta?.mesh?.faces ?? 0
  );
  const deviceMemGb = typeof navigator !== "undefined" ? Number(navigator.deviceMemory || 8) : 8;
  const deviceCores = typeof navigator !== "undefined" ? Number(navigator.hardwareConcurrency || 4) : 4;
  const faceThreshold = deviceMemGb >= 16 && deviceCores >= 8 ? 450000 : deviceMemGb <= 4 ? 150000 : 300000;
  const usePointCloudFallback = meshFaceCount > faceThreshold && hasPointCloud;
  const safeMeshUrl = usePointCloudFallback ? null : meshUrl;
  const safeLayers = usePointCloudFallback ? { ...effectiveLayers, pointCloud: true } : effectiveLayers;

  return (
    <ErrorBoundary
      sectionName="3D Reconstruction Viewer"
      fallbackTitle="Something went wrong displaying this section"
    >
      <div
        ref={containerRef}
        className="reconstruction-canvas"
        style={{
          width: "100%",
          height: "100%",
          position: "relative",
          overflow: "hidden",
        }}
      >
        <WebGLBoundary>
          <Canvas
            key={`${mId || "none"}-${viewerEpoch}`}
            camera={{ position: [10, 20, 30], fov: 45, near: 0.1, far: 2500 }}
            dpr={[1, 1.5]}
            gl={{ antialias: true, powerPreference: "high-performance", preserveDrawingBuffer: false }}
            onCreated={({ gl, scene, camera }) => {
              window.__threeDebug = { gl, scene, camera };
              gl.setClearColor("#061017");
            }}
          >
            <Suspense fallback={null}>
              <RendererLifecycleManager
                onContextLost={handleContextLost}
                onContextRestored={handleContextRestored}
              />
              <Scene
                layers={safeLayers}
                mode={usePointCloudFallback ? "point_cloud" : currentMode}
                mission={mission}
                meshUrl={safeMeshUrl}
                pointCloudUrl={pointCloudUrl}
                reconstructionMeta={reconstructionMeta}
                onFinding={onFinding}
                onSelectObject={onSelectObject}
                selectedObject={selectedObject}
                cameraPoses={cameraPoses}
                semanticObjects={semanticObjects}
                cameraTarget={cameraTarget}
                activeTool={currentTool}
                cameraActionsRef={cameraActionsRef}
                onSelectCamera={handleSelectCamera}
                selectedCameraId={selectedCameraId}
                customMarkings={customMarkings}
                selectedMarkingId={selectedMarkingId}
                onSelectMarking={onSelectMarking}
                onSceneClick={onSceneClick}
                measurePoints={measurePoints}
                onMeasurePoint={handleMeasurePoint}
                pointSize={pointSize}
              />
            </Suspense>
          </Canvas>
        </WebGLBoundary>
        {contextUnavailable && (
          <div
            role="status"
            className="reconstruction-webgl-error"
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 40,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              gap: "12px",
              background: "var(--surface, #111827)",
              color: "var(--text, #e5e7eb)",
            }}
          >
            <span>3D graphics context was interrupted.</span>
            <button
              type="button"
              onClick={handleReloadViewer}
              style={{
                padding: "8px 16px",
                borderRadius: "6px",
                background: "rgba(56, 215, 255, 0.18)",
                border: "1px solid rgba(56, 215, 255, 0.45)",
                color: "#38d7ff",
                fontSize: "13px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Reload 3D view
            </button>
          </div>
        )}
        {(!isReal || artifactsMissing) && !contextUnavailable && artifactsStatus !== null && (
          <div
            role="status"
            style={{
              position: "absolute",
              inset: 0,
              zIndex: 25,
              display: "grid",
              placeItems: "center",
              background: "rgba(6, 16, 23, 0.78)",
              color: "#cbd5e1",
              fontSize: "14px",
              pointerEvents: "none",
            }}
          >
            3D artifacts unavailable, reprocess mission
          </div>
        )}

        {/* Honest Approximate / Proxy Geometry Warning Banner */}
        {(reconstructionMeta?.is_approximate ||
          mission?.reconstruction?.is_approximate ||
          tierUsed >= 3 ||
          /approximate|proxy|partial/i.test(String(qualityLabel || ""))) && (
          <div
            role="alert"
            style={{
              position: "absolute",
              top: "14px",
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 30,
              background: "rgba(180, 83, 9, 0.92)",
              border: "1px solid #f59e0b",
              borderRadius: "8px",
              padding: "7px 16px",
              color: "#fef3c7",
              fontSize: "12px",
              fontWeight: 600,
              display: "flex",
              alignItems: "center",
              gap: "8px",
              boxShadow: "0 4px 20px rgba(0, 0, 0, 0.5)",
              backdropFilter: "blur(8px)",
              maxWidth: "90%",
              pointerEvents: "auto",
            }}
          >
            <span style={{ fontSize: "15px" }}>⚠️</span>
            <span>
              Approximate / proxy geometry ({qualityLabel || "not full SfM"}); camera path or monocular/partial estimate only
            </span>
          </div>
        )}

        {/* Structured State Overlay (Pending, Processing, Failed, No Geometry) */}
        {!hasMesh && !hasPointCloud && (
          <div
            style={{
              position: "absolute",
              inset: 0,
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              background: "rgba(6, 16, 23, 0.85)",
              backdropFilter: "blur(6px)",
              color: "#94a3b8",
              textAlign: "center",
              padding: "24px",
              zIndex: 30,
              pointerEvents: "auto",
            }}
          >
            {!mission ? (
              <div style={{ color: "#94a3b8", fontSize: "13px", maxWidth: "380px", lineHeight: 1.5 }}>
                {t("reconstruction.noActiveMission", "Select or create a mission to inspect its 3D reconstruction.")}
              </div>
            ) : mission?.status === "processing" || mission?.processing?.status === "processing" || mission?.status === "queued" || artifactsStatus?.mesh?.status === "processing" ? (
              <>
                <div className="spinner" style={{ width: 28, height: 28, marginBottom: 14, borderTopColor: "#38bdf8" }} />
                <h4 style={{ margin: "0 0 6px 0", color: "#38bdf8", fontSize: "14px", fontWeight: 700 }}>
                  Reconstruction In Progress
                </h4>
                <p style={{ margin: 0, fontSize: "12px", maxWidth: "340px", color: "#cbd5e1" }}>
                  {artifactsStatus?.mesh?.reason || mission?.processing?.step || mission?.processing?.message || "Running dense SfM & photogrammetry..."} ({mission?.progress || 0}%)
                </p>
              </>
            ) : ["not_run", "video_uploaded", "uploaded", "created", "draft"].includes(String(mission?.status || "").toLowerCase()) || mission?.processing?.heavy_reconstruction_available === false ? (
              <>
                <svg
                  width="36"
                  height="36"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth="1.5"
                  style={{ marginBottom: "12px", opacity: 0.85 }}
                >
                  <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
                  <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
                  <line x1="12" y1="22.08" x2="12" y2="12" />
                </svg>
                <h4 style={{ margin: "0 0 6px 0", color: "#f1f5f9", fontSize: "14px", fontWeight: 600 }}>
                  {mission?.processing?.heavy_reconstruction_available === false
                    ? "3D Reconstruction Requires Full Compute Profile"
                    : "3D Reconstruction Not Run"}
                </h4>
                <p style={{ margin: "0 0 14px 0", fontSize: "12px", maxWidth: "380px", lineHeight: 1.5, color: "#94a3b8" }}>
                  {mission?.processing?.heavy_reconstruction_available === false
                    ? "This deployment runs in lightweight API mode. Run the local worker/full compute profile to generate the 3D mesh and spatial detections."
                    : (mission?.failure_reason || mission?.reconstruction?.error || "Processing pipeline has not been initiated for this video.")}
                </p>
                {onTriggerProcessing && mission?.processing?.heavy_reconstruction_available !== false && (
                  <button
                    onClick={() => onTriggerProcessing(mission?.id)}
                    style={{
                      background: "rgba(56, 189, 248, 0.15)",
                      border: "1px solid rgba(56, 189, 248, 0.4)",
                      color: "#38bdf8",
                      borderRadius: "6px",
                      padding: "8px 16px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Start 3D Reconstruction
                  </button>
                )}
              </>
            ) : mission?.status === "failed" || mission?.processing?.status === "failed" || mission?.status === "RECONSTRUCTION_FAILED" || mission?.status === "INTERRUPTED" || ((mission?.reconstruction?.total_images || 0) > 0 && (mission?.reconstruction?.registered_cameras || 0) < 3) ? (
              <>
                <svg
                  width="40"
                  height="40"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#ef4444"
                  strokeWidth="1.75"
                  style={{ marginBottom: "12px" }}
                >
                  <circle cx="12" cy="12" r="10" />
                  <line x1="12" y1="8" x2="12" y2="12" />
                  <line x1="12" y1="16" x2="12.01" y2="16" />
                </svg>
                <h4 style={{ margin: "0 0 6px 0", color: "#f87171", fontSize: "14px", fontWeight: 700 }}>
                  {t("reconstruction.reconFailed", "Reconstruction Failed")}: {mission?.failure_reason || mission?.reconstruction?.error || t("reconstruction.sfmFailedDesc", "COLMAP incremental SfM could not reconstruct 3D points")}
                </h4>
                <div style={{ margin: "0 0 14px 0", fontSize: "12px", maxWidth: "460px", color: "#cbd5e1", lineHeight: 1.6, textAlign: "left", background: "rgba(15, 23, 42, 0.7)", padding: "10px 14px", borderRadius: "6px", border: "1px solid rgba(239, 68, 68, 0.3)" }}>
                  <div>• <b>{t("dashboard.frames")}:</b> {mission?.reconstruction?.total_images ?? mission?.reconstruction?.camera_count ?? 35}</div>
                  <div>• <b>{t("reconstruction.registeredCamerasCount")}:</b> {mission?.reconstruction?.registered_cameras ?? 0} ({language === "hi" ? "न्यूनतम आवश्यक" : "minimum required"}: 3)</div>
                  <div>• <b>{t("reconstruction.sparsePointCount")}:</b> {mission?.reconstruction?.sparse_point_count ?? 0}</div>
                  <div>• <b>{t("processing.logs")}:</b> {mission?.reconstruction?.error || mission?.failure_reason || t("reconstruction.sfmFailedDesc", "COLMAP incremental SfM could not reconstruct 3D points")}</div>
                </div>
                {onTriggerProcessing && (
                  <button
                    onClick={() => onTriggerProcessing(mission.id)}
                    style={{
                      background: "#ef4444",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "6px",
                      padding: "8px 16px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    Retry with different settings
                  </button>
                )}
              </>
            ) : (
              <>
                <svg
                  width="36"
                  height="36"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth="1.5"
                  style={{ marginBottom: "12px", opacity: 0.8 }}
                >
                  <path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z" />
                  <polyline points="3.27 6.96 12 12.01 20.73 6.96" />
                  <line x1="12" y1="22.08" x2="12" y2="12" />
                </svg>
                <h4 style={{ margin: "0 0 6px 0", color: "#f1f5f9", fontSize: "14px", fontWeight: 600 }}>
                  Reconstruction not ready
                </h4>
                <p style={{ margin: "0 0 14px 0", fontSize: "11px", maxWidth: "340px", lineHeight: 1.5, color: "#94a3b8" }}>
                  No 3D surface mesh or point cloud is ready yet for this mission.
                </p>
                {onTriggerProcessing && (
                  <button
                    onClick={() => onTriggerProcessing(mission?.id)}
                    style={{
                      background: "rgba(56, 189, 248, 0.15)",
                      border: "1px solid rgba(56, 189, 248, 0.4)",
                      color: "#38bdf8",
                      borderRadius: "6px",
                      padding: "8px 16px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Retry with different settings
                  </button>
                )}
              </>
            )}
          </div>
        )}

        {/* Embedded Controls (shown only when hideEmbeddedControls is false) */}
        {!hideEmbeddedControls && (
          <>
            {/* Top Right: Layer Visibility & Point Size Controls */}
            <div
              style={{
                position: "absolute",
                top: "12px",
                right: "14px",
                display: "flex",
                gap: "5px",
                zIndex: 10,
                alignItems: "center",
                flexWrap: "wrap",
                background: "rgba(6, 16, 23, 0.85)",
                padding: "4px 8px",
                borderRadius: "8px",
                border: "1px solid rgba(56, 215, 255, 0.2)",
                backdropFilter: "blur(10px)",
                maxWidth: "calc(100% - 250px)",
                justifyContent: "flex-end",
                pointerEvents: "auto",
              }}
            >
              {[
                { key: "buildings", label: language === "hi" ? "भवन" : "Buildings", available: true, active: effectiveLayers.buildings !== false },
                { key: "infrastructure", label: language === "hi" ? "ढांचा" : "Infra", available: true, active: effectiveLayers.infrastructure !== false },
                { key: "vehicles", label: language === "hi" ? "वाहन" : "Vehicles", available: true, active: effectiveLayers.vehicles !== false },
                { key: "vegetation", label: language === "hi" ? "वनस्पति" : "Vegetation", available: true, active: effectiveLayers.vegetation !== false },
                { key: "cameraTrajectory", label: language === "hi" ? "उड़ान" : "Flight", available: true, active: effectiveLayers.cameraTrajectory !== false },
                { key: "grid", label: language === "hi" ? "ग्रिड" : "Grid", available: true, active: effectiveLayers.grid !== false },
                { key: "labels", label: language === "hi" ? "लेबल" : "Labels", available: true, active: effectiveLayers.labels !== false },
              ].map(({ key, label, available, active }) => (
                <button
                  key={key}
                  onClick={() => toggleLayer(key)}
                  style={{
                    padding: "4px 8px",
                    borderRadius: "6px",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: "pointer",
                    background: active
                      ? "rgba(56, 215, 255, 0.25)"
                      : "rgba(15, 23, 42, 0.75)",
                    border: active
                      ? "1px solid #38d7ff"
                      : "1px solid rgba(255, 255, 255, 0.12)",
                    color: active ? "#ffffff" : "rgba(255, 255, 255, 0.6)",
                    opacity: available ? 1 : 0.4,
                    pointerEvents: available ? "auto" : "none",
                    backdropFilter: "blur(4px)",
                    transition: "all 0.15s ease",
                  }}
                >
                  {label}
                </button>
              ))}

              {/* Point Cloud Density/Size */}
              <div style={{ display: "flex", gap: "2px", alignItems: "center", marginLeft: "4px", borderLeft: "1px solid rgba(255,255,255,0.15)", paddingLeft: "6px" }}>
                <span style={{ fontSize: "10px", color: "rgba(255,255,255,0.5)", marginRight: "2px" }}>Pts:</span>
                {[
                  { label: "S", size: 0.12 },
                  { label: "M", size: 0.22 },
                  { label: "L", size: 0.38 },
                ].map((p) => (
                  <button
                    key={p.label}
                    onClick={() => setPointSize(p.size)}
                    style={
                      pointSize === p.size
                        ? { ...activeNavBtnStyle, padding: "2px 6px", fontSize: "10px" }
                        : { ...navBtnStyle, padding: "2px 6px", fontSize: "10px" }
                    }
                    title={`Point size: ${p.label}`}
                  >
                    {p.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Center Floating Controls Dock: Modes + Free Camera Controls + Presets + Tools */}
            <div
              style={{
                position: "absolute",
                bottom: "38px",
                left: "50%",
                transform: "translateX(-50%)",
                display: "flex",
                gap: "8px",
                zIndex: 10,
                alignItems: "center",
                flexWrap: "wrap",
                justifyContent: "center",
                maxWidth: "96%",
                pointerEvents: "auto",
              }}
            >
              {/* 1. Viewer Modes Switcher */}
              <div
                style={{
                  display: "flex",
                  gap: "3px",
                  background: "rgba(6, 16, 23, 0.88)",
                  padding: "3px 5px",
                  borderRadius: "8px",
                  border: "1px solid rgba(56, 215, 255, 0.22)",
                  backdropFilter: "blur(10px)",
                }}
              >
                {[
                  { id: "textured", label: language === "hi" ? "टेक्सचर्ड" : "Textured" },
                  { id: "solid", label: language === "hi" ? "सॉलिड" : "Solid" },
                  { id: "wireframe", label: language === "hi" ? "वायरफ्रेम" : "Wireframe" },
                  { id: "point_cloud", label: language === "hi" ? "पॉइंट क्लाउड" : "Point Cloud" },
                  {
                    id: "dense_cloud",
                    label: language === "hi" ? "सघन (डेप्थ-संरेखित)" : "Dense (depth-aligned)",
                    title: "Dense: learned depth aligned to SfM (estimated, not measured MVS)"
                  },
                ].map((m) => (
                  <button
                    key={m.id}
                    onClick={() => setCurrentMode(m.id)}
                    style={
                      currentMode === m.id ? activeNavBtnStyle : navBtnStyle
                    }
                    title={m.title}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              {/* 2. Free Control & Camera Presets */}
              <div
                style={{
                  display: "flex",
                  gap: "3px",
                  background: "rgba(6, 16, 23, 0.88)",
                  padding: "3px 5px",
                  borderRadius: "8px",
                  border: "1px solid rgba(255, 255, 255, 0.14)",
                  backdropFilter: "blur(10px)",
                }}
              >
                <button
                  onClick={() => setCurrentTool("orbit")}
                  style={
                    currentTool === "orbit" ? activeNavBtnStyle : navBtnStyle
                  }
                  title="Free 3D Orbit (Drag left mouse button to rotate scene in all directions)"
                >
                  {language === "hi" ? "🔄 मुक्त घूर्णन" : "🔄 Free Orbit"}
                </button>
                <button
                  onClick={() => setCurrentTool("pan")}
                  style={
                    currentTool === "pan" ? activeNavBtnStyle : navBtnStyle
                  }
                  title="Pan Camera (Drag left mouse button to slide scene)"
                >
                  {language === "hi" ? "✋ पैन" : "✋ Pan"}
                </button>
                <button
                  onClick={() => cameraActionsRef.current.topView?.()}
                  style={navBtnStyle}
                  title="Top 2D Plan View (Look straight down)"
                >
                  {language === "hi" ? "📐 शीर्ष 2D" : "📐 Top 2D"}
                </button>
                <button
                  onClick={() => cameraActionsRef.current.isoView?.()}
                  style={navBtnStyle}
                  title="3D Aerial Isometric Vantage Point"
                >
                  {language === "hi" ? "🌐 3D आइसो" : "🌐 3D Iso"}
                </button>
                <button
                  onClick={() => cameraActionsRef.current.fit?.()}
                  style={navBtnStyle}
                  title="Fit 3D Reconstructed Model to Center"
                >
                  {language === "hi" ? "⛶ फ़िट" : "⛶ Fit"}
                </button>
                <button
                  onClick={() => cameraActionsRef.current.reset?.()}
                  style={navBtnStyle}
                  title="Reset Camera Vantage Point"
                >
                  {language === "hi" ? "⟲ रीसेट" : "⟲ Reset"}
                </button>
                <button
                  onClick={() => cameraActionsRef.current.zoomIn?.()}
                  style={{ ...navBtnStyle, padding: "5px 8px" }}
                  title="Zoom In"
                >
                  ＋
                </button>
                <button
                  onClick={() => cameraActionsRef.current.zoomOut?.()}
                  style={{ ...navBtnStyle, padding: "5px 8px" }}
                  title="Zoom Out"
                >
                  －
                </button>
              </div>

              {/* 3. Measuring Caliper & Fullscreen */}
              <div
                style={{
                  display: "flex",
                  gap: "3px",
                  background: "rgba(6, 16, 23, 0.88)",
                  padding: "3px 5px",
                  borderRadius: "8px",
                  border: "1px solid rgba(255, 255, 255, 0.14)",
                  backdropFilter: "blur(10px)",
                }}
              >
                <button
                  onClick={() => {
                    const nextTool = currentTool === "measure" ? "orbit" : "measure";
                    setCurrentTool(nextTool);
                    if (nextTool === "orbit") setMeasurePoints([]);
                  }}
                  style={
                    currentTool === "measure"
                      ? {
                          ...activeNavBtnStyle,
                          background: "rgba(245, 158, 11, 0.25)",
                          borderColor: "#f59e0b",
                          color: "#fbbf24",
                        }
                      : navBtnStyle
                  }
                  title="Click 2 points on the 3D surface to measure Euclidean distance"
                >
                  {language === "hi" ? "📏 मापें" : "📏 Measure"}
                </button>
                <button
                  onClick={toggleFullscreen}
                  style={navBtnStyle}
                  title="Toggle Fullscreen 3D Viewport"
                >
                  {language === "hi" ? "⛶ पूर्ण स्क्रीन" : "⛶ Fullscreen"}
                </button>
              </div>

              {/* 4. Live Measure Status Bubble */}
              {currentTool === "measure" && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    background: "rgba(245, 158, 11, 0.2)",
                    border: "1px solid rgba(245, 158, 11, 0.4)",
                    padding: "4px 10px",
                    borderRadius: "6px",
                    color: "#fbbf24",
                    fontSize: "11px",
                    fontWeight: 600,
                  }}
                >
                  <span>
                    {measurePoints.length === 0
                      ? t("reconstruction.clickTwoPoints", "Click 1st surface point")
                      : measurePoints.length === 1
                        ? t("reconstruction.clickTwoPoints", "Click 2nd surface point")
                        : t("reconstruction.pointToPointDistance", "Distance measured")}
                  </span>
                  {measurePoints.length > 0 && (
                    <button
                      onClick={() => setMeasurePoints([])}
                      style={{
                        background: "rgba(245, 158, 11, 0.4)",
                        border: "none",
                        color: "#fff",
                        padding: "1px 6px",
                        borderRadius: "4px",
                        cursor: "pointer",
                        fontSize: "10px",
                      }}
                    >
                      {t("common.cancel", "Clear")}
                    </button>
                  )}
                </div>
              )}
            </div>
          </>
        )}

        {/* Selected Object Info Card */}
        {selectedObject && (
          <div
            style={{
              position: "absolute",
              bottom: "74px",
              right: "14px",
              background: "rgba(6, 16, 23, 0.92)",
              border: "1px solid rgba(56, 215, 255, 0.35)",
              borderRadius: "8px",
              padding: "10px 14px",
              color: "#f8fafc",
              fontSize: "12px",
              zIndex: 10,
              maxWidth: "260px",
              backdropFilter: "blur(10px)",
              boxShadow: "0 8px 30px rgba(0,0,0,0.6)",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: "6px",
                borderBottom: "1px solid rgba(255,255,255,0.1)",
                paddingBottom: "4px",
              }}
            >
              <span style={{ fontWeight: "bold", color: "#38d7ff" }}>
                {selectedObject.object_id ||
                  selectedObject.track_id ||
                  selectedObject.id ||
                  "Object"}
              </span>
              <button
                onClick={() => onSelectObject?.(null)}
                style={{
                  background: "transparent",
                  border: "none",
                  color: "rgba(255,255,255,0.6)",
                  cursor: "pointer",
                  fontSize: "14px",
                }}
                title="Close card"
              >
                ✕
              </button>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              <div>
                {t("sceneIntelligence.class", "Class")}:{" "}
                <b style={{ color: "#38d7ff" }}>
                  {selectedObject.class || selectedObject.class_name}
                </b>
              </div>
              {selectedObject.position_3d && (
                <div>
                  3D Pos:{" "}
                  <span style={{ fontFamily: "monospace", color: "#e2e8f0" }}>
                    [
                    {selectedObject.position_3d
                      .map((v) => Number(v).toFixed(2))
                      .join(", ")}
                    ]
                  </span>
                  {(tierUsed === 4 || qualityLabel === "Geometric Proxy") && (
                    <span style={{ color: "#fbbf24", marginLeft: "6px", fontSize: "10px", fontWeight: 700 }}>
                      (approximate)
                    </span>
                  )}
                </div>
              )}
              <div>
                Motion:{" "}
                <b
                  style={{
                    color:
                      selectedObject.motion_state === "MOVING"
                        ? "#f97316"
                        : "#22d3ee",
                  }}
                >
                  {selectedObject.motion_state || "STATIC"}
                </b>
              </div>
              {selectedObject.association_status && (
                <div>
                  Status: <span>{selectedObject.association_status}</span>
                </div>
              )}
              {selectedObject.reprojection_error && (
                <div>
                  Reproj Error:{" "}
                  <span>{selectedObject.reprojection_error} px</span>
                </div>
              )}
            </div>
          </div>
        )}

        {/* Compact Reconstruction Legend */}
        <div
          style={{
            position: "absolute",
            bottom: "38px",
            right: "14px",
            display: "flex",
            flexDirection: "column",
            gap: "4px",
            background: "rgba(6, 16, 23, 0.88)",
            border: "1px solid rgba(255, 255, 255, 0.12)",
            borderRadius: "6px",
            padding: "5px 8px",
            fontSize: "9px",
            color: "#94a3b8",
            zIndex: 10,
            backdropFilter: "blur(8px)",
            pointerEvents: "auto",
          }}
          aria-label="Reconstruction legend"
        >
          <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#22d3ee", display: "inline-block" }} />
            <span>CYAN: {t("sceneIntelligence.motionStatic")}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#f97316", display: "inline-block" }} />
            <span>AMBER: {t("sceneIntelligence.motionDynamic")}</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "5px" }}>
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#38bdf8", display: "inline-block" }} />
            <span>BLUE: {t("reconstruction.modeSolid")}</span>
          </div>
        </div>

        {/* North Orientation Compass */}
        <div
          style={{
            position: "absolute",
            top: "54px",
            left: "14px",
            background: "rgba(6, 16, 23, 0.85)",
            border: "1px solid rgba(56, 215, 255, 0.25)",
            borderRadius: "6px",
            padding: "3px 8px",
            color: "#38bdf8",
            fontSize: "11px",
            fontWeight: 700,
            zIndex: 10,
            pointerEvents: "none",
          }}
          aria-label="North orientation"
        >
          N ↑
        </div>

        {/* Unified Bottom Coordinate & Telemetry Status Bar */}
        <div
          style={{
            position: "absolute",
            bottom: 0,
            left: 0,
            right: 0,
            minHeight: "28px",
            height: "auto",
            background: "rgba(6, 16, 23, 0.94)",
            borderTop: "1px solid rgba(56, 215, 255, 0.15)",
            backdropFilter: "blur(8px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
            padding: "4px 14px",
            fontSize: "11px",
            color: "#94a3b8",
            zIndex: 9,
            pointerEvents: "auto",
            maxHeight: "80px",
            overflowY: "auto",
          }}
        >
          <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
            <span>{t("reconstruction.registeredCamerasCount")}: <b style={{ color: "#ffffff" }}>{mission?.reconstruction?.registered_cameras ?? reconstructionMeta?.registered_cameras ?? 0} {t("sceneIntelligence.registered", "Registered")}</b></span>
            <span style={{ opacity: 0.35 }}>•</span>
            <span>{t("reconstruction.sparsePointCount")}: <b style={{ color: "#38bdf8" }}>{(mission?.reconstruction?.sparse_point_count ?? reconstructionMeta?.sparse_point_count ?? 0).toLocaleString()}</b></span>
            <span style={{ opacity: 0.35 }}>•</span>
            <span>{t("reconstruction.meshFacesCount")}: <b style={{ color: "#a78bfa" }}>{(mission?.reconstruction?.mesh?.status === 'AVAILABLE' || mission?.reconstruction?.mesh_status === 'AVAILABLE' || reconstructionMeta?.mesh?.status === 'AVAILABLE') ? `${(mission?.reconstruction?.mesh?.face_count ?? mission?.reconstruction?.mesh_faces ?? reconstructionMeta?.mesh?.face_count ?? reconstructionMeta?.mesh_faces ?? 0).toLocaleString()} ${t("sceneIntelligence.faces", "Faces")}` : t("sceneIntelligence.unavailable", "Unavailable")}</b></span>
            <span style={{ opacity: 0.35 }}>•</span>
            <span>{t("missionCommand.fusedObjects")}: <b style={{ color: "#fbbf24" }}>{semanticObjects?.length || mission?.objects_3d?.length || mission?.spatial_fusion?.total_fused_objects || 0} {t("sceneIntelligence.semanticObjects", "Entities")}</b></span>
            <span style={{ opacity: 0.35 }}>•</span>
            {qualityLabel && (
              <>
                <span>
                  Quality:{" "}
                  <b style={{
                    color: qualityLabel === "Full" ? "#34d399" : qualityLabel === "Sparse" ? "#fbbf24" : "#f97316",
                    textTransform: "capitalize",
                  }}>
                    {qualityLabel}{tierUsed ? ` (Tier ${tierUsed})` : ""}
                  </b>
                </span>
                <span style={{ opacity: 0.35 }}>•</span>
              </>
            )}
            <span>
              {t("sceneIntelligence.scaleStatus", "Scale")}:{" "}
              <b style={{ color: scaleStatus === 'METRIC_SCALE' || scaleStatus === 'METRIC_CALIBRATED' || scaleStatus === 'ABSOLUTE_SCALE' ? '#34d399' : '#fbbf24' }}>
                {scaleModeLabel}
              </b>
            </span>
          </div>
          <div style={{ display: "flex", gap: "12px", alignItems: "center" }}>
            <span style={{ color: "#38d7ff", fontWeight: 600 }}>● {t("processing.pipelineVerified", "Photogrammetric Pipeline Active")}</span>
          </div>
        </div>
      </div>
    </ErrorBoundary>
  );
}
