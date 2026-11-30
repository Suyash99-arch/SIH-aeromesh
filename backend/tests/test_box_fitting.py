import math
from backend.box_fitting import fit_oriented_3d_box


def test_fit_oriented_3d_box_moving_vehicle_heading():
    pts = [
        [0.0, 0.0, 0.0],
        [1.8, 0.0, 0.0],
        [3.0, 1.4, 3.0],
        [4.8, 1.4, 3.0],
    ]
    traj = [[0.0, 0.0, 0.0], [4.0, 0.0, 4.0]]
    box = fit_oriented_3d_box(pts, "car", trajectory_pts=traj)
    assert abs(box["yaw_rad"] - math.atan2(4.0, 4.0)) < 0.05
    assert box["dimensions"][0] >= 1.4
    assert box["dimensions"][2] >= 3.0


def test_fit_oriented_3d_box_flags_out_of_range_and_insufficient_points():
    empty = fit_oriented_3d_box([], "car")
    assert empty["size_status"] == "INSUFFICIENT_POINTS"
    assert empty["low_confidence"] is True

    huge = fit_oriented_3d_box(
        [[0.0, 0.0, 0.0], [20.0, 0.0, 0.0], [20.0, 10.0, 25.0], [0.0, 0.0, 25.0]],
        "car",
    )
    assert huge["size_status"] == "OUT_OF_RANGE"
    assert huge["low_confidence"] is True
    assert huge["dimensions"][2] <= 5.6
