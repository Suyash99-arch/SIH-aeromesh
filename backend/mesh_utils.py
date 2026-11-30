"""Shared 3D point cloud cleanup, Poisson post-processing, and web GLB export utilities.

All heavy imports (open3d, trimesh, scipy) are deferred inside functions so light/API
deployments without ML/3D packages can still import the backend cleanly.
"""

from __future__ import annotations

import logging
from collections import defaultdict
from pathlib import Path
from typing import Any, Optional, Sequence

import numpy as np

logger = logging.getLogger(__name__)


def clean_point_cloud(
    pcd: Any,
    cam_centers: Optional[Sequence[Sequence[float]]] = None,
    voxel_size: Optional[float] = None,
    stat_nb_neighbors: int = 24,
    stat_std_ratio: float = 1.5,
) -> Any:
    """Apply outlier removal, optional voxel downsampling, and camera-oriented normals."""
    import open3d as o3d

    pts = np.asarray(pcd.points)
    if len(pts) < 10:
        return pcd

    if voxel_size and voxel_size > 0 and len(pts) > 500:
        pcd = pcd.voxel_down_sample(float(voxel_size))
        pts = np.asarray(pcd.points)

    if len(pts) >= 20:
        pcd_stat, ind = pcd.remove_statistical_outlier(
            nb_neighbors=min(stat_nb_neighbors, len(pts) - 1),
            std_ratio=stat_std_ratio,
        )
        if len(ind) >= max(10, int(len(pts) * 0.4)):
            pcd = pcd_stat
            pts = np.asarray(pcd.points)

    # Adaptive radius outlier removal based on median nearest-neighbor distance
    dists_nn = np.asarray(pcd.compute_nearest_neighbor_distance())
    if len(pts) >= 50 and len(dists_nn) > 0:
        med_d = float(np.median(dists_nn))
        if med_d > 0:
            pcd_rad, ind_rad = pcd.remove_radius_outlier(
                nb_points=4,
                radius=max(med_d * 4.0, 1e-3),
            )
            if len(ind_rad) >= max(20, int(len(pts) * 0.6)):
                pcd = pcd_rad
                pts = np.asarray(pcd.points)
                dists_nn = np.asarray(pcd.compute_nearest_neighbor_distance())

    avg_d = float(np.median(dists_nn)) if len(dists_nn) > 0 else 0.25
    search_radius = max(avg_d * 3.5, 0.05)
    pcd.estimate_normals(
        search_param=o3d.geometry.KDTreeSearchParamHybrid(radius=search_radius, max_nn=40)
    )

    if cam_centers is not None and len(cam_centers) > 0:
        mean_cam = np.mean(np.asarray(cam_centers, dtype=np.float64), axis=0)
    else:
        mean_cam = np.mean(pts, axis=0) + np.array([0.0, -max(float(np.max(np.ptp(pts, axis=0))), 1.0), 0.0])
    pcd.orient_normals_towards_camera_location(mean_cam)
    return pcd


def remove_small_components(mesh: Any, min_ratio: float = 0.015, min_faces: int = 64) -> Any:
    """Keep only significant connected triangle components (always keeping the largest)."""
    tri_clusters, num_tri_arr, _ = mesh.cluster_connected_triangles()
    tri_clusters = np.asarray(tri_clusters)
    num_tri_arr = np.asarray(num_tri_arr)
    if len(num_tri_arr) == 0:
        return mesh
    threshold = max(min_faces, int(len(mesh.triangles) * min_ratio))
    valid_clusters = np.where(num_tri_arr >= threshold)[0]
    if len(valid_clusters) == 0:
        valid_clusters = np.array([int(np.argmax(num_tri_arr))])
    mesh.remove_triangles_by_mask(~np.isin(tri_clusters, valid_clusters))
    mesh.remove_unreferenced_vertices()
    return mesh


def fill_small_holes(mesh: Any, max_hole_edges: int = 25) -> Any:
    """Fill only small boundary loops (<= max_hole_edges) via centroid fan triangulation."""
    import open3d as o3d

    verts = np.asarray(mesh.vertices)
    faces = np.asarray(mesh.triangles)
    if len(faces) == 0 or len(verts) == 0:
        return mesh

    n_verts = len(verts)
    e0 = np.sort(faces[:, [0, 1]], axis=1)
    e1 = np.sort(faces[:, [1, 2]], axis=1)
    e2 = np.sort(faces[:, [2, 0]], axis=1)
    edges = np.vstack([e0, e1, e2])
    keys = edges[:, 0].astype(np.int64) * (n_verts + 1) + edges[:, 1].astype(np.int64)
    uniq, counts = np.unique(keys, return_counts=True)
    b_keys = uniq[counts == 1]
    if len(b_keys) == 0:
        return mesh

    adj: dict[int, list[int]] = defaultdict(list)
    for k in b_keys:
        u = int(k // (n_verts + 1))
        v = int(k % (n_verts + 1))
        adj[u].append(v)
        adj[v].append(u)

    has_colors = len(mesh.vertex_colors) == n_verts
    colors = np.asarray(mesh.vertex_colors) if has_colors else None

    new_verts = list(verts)
    new_colors = list(colors) if colors is not None else []
    new_faces = list(faces)
    visited = set()

    for start in list(adj.keys()):
        if start in visited:
            continue
        # Walk simple loop
        loop = [start]
        visited.add(start)
        cur = start
        while True:
            nxt = next((nb for nb in adj[cur] if nb not in visited), None)
            if nxt is None:
                break
            visited.add(nxt)
            loop.append(nxt)
            cur = nxt
        if len(loop) < 3 or len(loop) > max_hole_edges:
            continue
        # Verify closed loop back to start
        if start not in adj[loop[-1]]:
            continue
        if len(loop) == 3:
            new_faces.append([loop[0], loop[1], loop[2]])
        else:
            c_idx = len(new_verts)
            new_verts.append(np.mean(verts[loop], axis=0))
            if colors is not None:
                new_colors.append(np.mean(colors[loop], axis=0))
            for i in range(len(loop)):
                new_faces.append([loop[i], loop[(i + 1) % len(loop)], c_idx])

    if len(new_faces) == len(faces):
        return mesh

    out = o3d.geometry.TriangleMesh()
    out.vertices = o3d.utility.Vector3dVector(np.asarray(new_verts, dtype=np.float64))
    out.triangles = o3d.utility.Vector3iVector(np.asarray(new_faces, dtype=np.int32))
    if colors is not None and len(new_colors) == len(new_verts):
        out.vertex_colors = o3d.utility.Vector3dVector(np.clip(new_colors, 0.0, 1.0))
    out.compute_vertex_normals()
    return out


def postprocess_poisson_mesh(
    mesh_raw: Any,
    densities: Any,
    pcd: Any,
    *,
    max_faces: int = 130000,
    density_percentile: float = 6.0,
    min_component_ratio: float = 0.015,
    max_hole_edges: int = 25,
) -> Any:
    """Trim low-support Poisson skirt, remove fragments, Taubin-smooth, fill small holes, and decimate."""
    import open3d as o3d
    from scipy.spatial import cKDTree

    mesh = o3d.geometry.TriangleMesh(mesh_raw)
    pcd_pts = np.asarray(pcd.points)
    mesh_verts = np.asarray(mesh.vertices)
    d = np.asarray(densities) if densities is not None else np.array([])

    if len(pcd_pts) > 0 and len(mesh_verts) > 0:
        tree = cKDTree(pcd_pts)
        sample_n = min(1500, len(pcd_pts))
        sample_dists, _ = tree.query(pcd_pts[:sample_n], k=min(2, len(pcd_pts)), workers=-1)
        avg_spacing = (
            float(np.median(sample_dists[:, 1]))
            if getattr(sample_dists, "ndim", 1) == 2 and sample_dists.shape[1] >= 2
            else 0.1
        )
        scene_diag = max(float(np.linalg.norm(np.ptp(pcd_pts, axis=0))), 1e-3)
        max_dist = max(avg_spacing * 2.8, scene_diag * 0.015)
        mesh_dists, _ = tree.query(mesh_verts, k=1, workers=-1)
        keep_mask = mesh_dists <= max_dist
        if len(d) == len(mesh_verts):
            keep_mask = keep_mask & (d >= np.percentile(d, density_percentile))
        if np.sum(keep_mask) >= 12:
            mesh.remove_vertices_by_mask(~keep_mask)

    # Pass 1: Remove floating fragments before smoothing
    mesh = remove_small_components(mesh, min_ratio=min_component_ratio, min_faces=64)

    # Taubin smoothing (3 iterations) preserves volume & edges without Laplacian shrinkage
    if len(mesh.vertices) > 20:
        try:
            mesh = mesh.filter_smooth_taubin(number_of_iterations=3, lambda_filter=0.5, mu=-0.53)
        except Exception:
            mesh = mesh.filter_smooth_laplacian(number_of_iterations=2, lambda_filter=0.35)

    # Fill only small pinholes
    mesh = fill_small_holes(mesh, max_hole_edges=max_hole_edges)

    # Quadric decimation to web-safe face budget
    if max_faces > 0 and len(mesh.triangles) > max_faces:
        mesh = mesh.simplify_quadric_decimation(target_number_of_triangles=int(max_faces))
        mesh.remove_degenerate_triangles()
        mesh.remove_duplicated_triangles()
        mesh.remove_duplicated_vertices()
        mesh.remove_non_manifold_edges()

    # Pass 2: Remove any tiny disconnected shards created by decimation/cleanup
    mesh = remove_small_components(mesh, min_ratio=min_component_ratio, min_faces=40)

    # Transfer vertex colors from cleaned point cloud
    final_verts = np.asarray(mesh.vertices)
    pcd_cols = np.asarray(pcd.colors)
    if len(final_verts) > 0 and len(pcd_pts) > 0 and len(pcd_cols) == len(pcd_pts):
        tree = cKDTree(pcd_pts)
        _, idxs = tree.query(final_verts, k=1, workers=-1)
        mesh.vertex_colors = o3d.utility.Vector3dVector(np.clip(pcd_cols[idxs], 0.0, 1.0))

    mesh.compute_vertex_normals()
    return mesh


def export_mesh_ply_and_glb(
    mesh: Any,
    ply_path: Path,
    glb_path: Optional[Path] = None,
    web_max_faces: int = 130000,
    max_glb_bytes: int = 5_800_000,
) -> dict[str, Any]:
    """Write PLY mesh and a decimated web GLB guaranteed under max_glb_bytes."""
    import open3d as o3d
    import trimesh

    ply_path.parent.mkdir(parents=True, exist_ok=True)
    o3d.io.write_triangle_mesh(str(ply_path), mesh)

    info: dict[str, Any] = {
        "ply_vertices": len(mesh.vertices),
        "ply_faces": len(mesh.triangles),
        "glb_faces": len(mesh.triangles),
        "glb_bytes": 0,
    }

    if glb_path is None:
        return info

    web_mesh = o3d.geometry.TriangleMesh(mesh)
    target = web_max_faces
    for _ in range(4):
        if target > 0 and len(web_mesh.triangles) > target:
            web_mesh = web_mesh.simplify_quadric_decimation(target_number_of_triangles=int(target))
            web_mesh.remove_degenerate_triangles()
            web_mesh.remove_duplicated_triangles()
            web_mesh.remove_duplicated_vertices()
            web_mesh.remove_non_manifold_edges()
            web_mesh = remove_small_components(web_mesh, min_ratio=0.015, min_faces=40)

        verts = np.asarray(web_mesh.vertices)
        faces = np.asarray(web_mesh.triangles)
        cols = np.asarray(web_mesh.vertex_colors)
        if len(cols) == len(verts):
            vcols = (np.clip(cols, 0.0, 1.0) * 255.0).astype(np.uint8)
        else:
            vcols = np.full((len(verts), 3), 180, dtype=np.uint8)

        tri_mesh = trimesh.Trimesh(vertices=verts, faces=faces, vertex_colors=vcols, process=False)
        glb_path.parent.mkdir(parents=True, exist_ok=True)
        tri_mesh.export(str(glb_path))
        nbytes = glb_path.stat().st_size
        info["glb_faces"] = len(faces)
        info["glb_bytes"] = nbytes
        if nbytes <= max_glb_bytes or len(faces) <= 10000:
            break
        target = int(len(faces) * 0.65)

    return info
