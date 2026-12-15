"""G3-22：分割結果頁的「預測與標註比較」圖（image_segmentation.segmentation_examples）。"""
import base64
import importlib.util
import io
from pathlib import Path

import numpy as np
from PIL import Image

TEMPLATE = Path(__file__).resolve().parents[1] / "trainer" / "templates" / "image_segmentation.py"


def _module():
    spec = importlib.util.spec_from_file_location("image_segmentation_under_test", TEMPLATE)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _part(n, groups, size=32):
    rng = np.random.default_rng(0)
    return [{"id": f"s{i}", "group": groups[i], "image": rng.random((size, size, 1)).astype("float32")} for i in range(n)]


def test_examples_pick_foreground_slices_one_per_case_first():
    seg = _module()
    truth = np.zeros((6, 32, 32), dtype="int32")
    truth[1, 2:10, 2:10] = 1          # A，面積 64
    truth[2, 2:20, 2:20] = 1          # A，面積 324（A 的代表）
    truth[4, 5:9, 5:9] = 1            # B
    predicted = truth.copy()
    part = _part(6, ["A", "A", "A", "B", "B", "C"])
    out = seg.segmentation_examples(part, predicted, truth, classes=2, limit=2)
    assert [e["id"] for e in out] == ["s2", "s4"], "先每位病人一張，面積大的優先；沒標註的切片不選"
    assert out[0]["dice"] == 1.0 and out[0]["group"] == "A"
    image = Image.open(io.BytesIO(base64.b64decode(out[0]["predicted"])))
    assert image.format == "PNG" and image.size == (32, 32) and image.mode == "RGB"


def test_examples_fill_from_same_case_and_overlay_colors():
    seg = _module()
    truth = np.zeros((2, 8, 8), dtype="int32")
    truth[:, :4, :4] = 1
    predicted = np.zeros_like(truth)
    out = seg.segmentation_examples(_part(2, ["A", "A"], 8), predicted, truth, classes=2)
    assert len(out) == 2 and out[0]["dice"] == 0.0
    plain = np.asarray(Image.open(io.BytesIO(base64.b64decode(out[0]["image"]))))
    labelled = np.asarray(Image.open(io.BytesIO(base64.b64decode(out[0]["truth"]))))
    assert (plain[:4, :4] != labelled[:4, :4]).any() and (plain[4:, 4:] == labelled[4:, 4:]).all()


def test_no_foreground_means_no_examples():
    seg = _module()
    truth = np.zeros((3, 8, 8), dtype="int32")
    assert seg.segmentation_examples(_part(3, ["A", "B", "C"], 8), truth, truth, classes=2) == []
