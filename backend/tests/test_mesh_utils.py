import numpy as np
import pytest

o3d = pytest.importorskip("open3d")
trimesh = pytest.importorskip("trimesh")
scipy = pytest.importorskip("scipy")

from backend.mesh_utils import (
    clean_point_cloud,
    export_mesh_ply_and_glb,
    fill_small_holes,
    postprocess_poisson_mesh,
    remove_small_components,
)


def _make_synthetic_terrain_pcd(n_grid: int = 35) -> "o3d.geometry.PointCloud":
    xs = np.linspace(-5.0, 5.0, n_grid)
    zs = np.linspace(-5.0, 5.0, n_grid)
    gx, gz = np.meshgrid(xs, zs)
    gy = 0.6 * np.sin(0.5 * gx) * np.cos(0.5 * gz)
    pts = np.stack([gx.ravel(), gy.ravel(), gz.ravel()], axis=1)
    cols = np.clip(0.3 + 0.5 * (pts[:, 1:2] + 0.6) / 1.2, 0.1, 0.9) * np.array([[0.4, 0.8, 0.5]])
    pcd = o3d.geometry.PointCloud()
    pcd.points = o3d.utility.Vector3dVector(pts)
    pcd.colors = o3d.utility.Vector3dVector(np.broadcast_to(cols, pts.shape).copy())
    return pcd


def test_clean_point_cloud_removes_far_outliers():
    pcd = _make_synthetic_terrain_pcd(30)
    core_pts = np.asarray(pcd.points)
    outliers = np.array([[40.0, 40.0, 40.0], [-45.0, 30.0, -40.0], [35.0, -35.0, 35.0]])
    all_pts = np.vstack([core_pts, outliers])
    all_cols = np.vstack([np.asarray(pcd.colors), np.ones((len(outliers), 3))])
    noisy = o3d.geometry.PointCloud()
    noisy.points = o3d.utility.Vector3dVector(all_pts)
    noisy.colors = o3d.utility.Vector3dVector(all_cols)

    cleaned = clean_point_cloud(noisy, cam_centers=[[0.0, 10.0, 0.0]])
    c_pts = np.asarray(cleaned.points)
    assert len(c_pts) >= len(core_pts) * 0.85
    assert np.max(np.abs(c_pts)) < 10.0
    assert cleaned.has_normals()


def test_postprocess_removes_fragments_fills_small_holes_and_decimates():
    pcd = _make_synthetic_terrain_pcd(32)
    pcd = clean_point_cloud(pcd, cam_centers=[[0.0, 10.0, 0.0]])
    mesh_raw, densities = o3d.geometry.TriangleMesh.create_from_point_cloud_poisson(pcd, depth=7)

    # Inject a disconnected floating fragment
    frag = o3d.geometry.TriangleMesh.create_box(0.2, 0.2, 0.2)
    frag.translate([20.0, 20.0, 20.0])
    combined = mesh_raw + frag

    pad_d = np.concatenate([np.asarray(densities), np.full(len(frag.vertices), np.max(densities))])
    bbox_before = np.ptp(np.asarray(pcd.points), axis=0)

    out = postprocess_poisson_mesh(combined, pad_d, pcd, max_faces=1500, density_percentile=10.0)
    assert 100 <= len(out.triangles) <= 1500
    tri_clusters, _, _ = out.cluster_connected_triangles()
    assert len(np.unique(tri_clusters)) == 1

    bbox_after = np.ptp(np.asarray(out.vertices), axis=0)
    # Overall XZ extent must stay within 25% of input cloud bounds
    assert np.all(bbox_after[[0, 2]] >= bbox_before[[0, 2]] * 0.75)
    assert np.all(bbox_after[[0, 2]] <= bbox_before[[0, 2]] * 1.25)


def test_fill_small_holes_and_export_glb(tmp_path):
    sphere = o3d.geometry.TriangleMesh.create_sphere(radius=2.0, resolution=12)
    sphere.paint_uniform_color([0.3, 0.6, 0.8])
    # Remove one vertex to create a small pinhole
    keep = np.ones(len(sphere.vertices), dtype=bool)
    keep[0] = False
    sphere.remove_vertices_by_mask(~keep)

    repaired = fill_small_holes(sphere, max_hole_edges=25)
    assert len(repaired.triangles) > len(sphere.triangles)

    ply_path = tmp_path / "out.ply"
    glb_path = tmp_path / "out.glb"
    info = export_mesh_ply_and_glb(repaired, ply_path, glb_path, web_max_faces=1000, max_glb_bytes=500_000)
    assert ply_path.is_file()
    assert glb_path.is_file()
    assert info["glb_bytes"] <= 500_000
    assert info["glb_faces"] <= 1000
