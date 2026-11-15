"""預訓練骨幹的共用程式（imagekit）：骨幹與 Resize 的檢查、權重檔的來源、物件偵測（CenterNet）的目標與解碼、偵測指標。
不需要 TensorFlow。"""
import numpy as np
import pytest

import imagekit


def test_check_backbone_explains_resize_requirements():
    imagekit.check_backbone("simple", (16, 16), multiple=True)          # simple 沒有限制
    imagekit.check_backbone("densenet121", (224, 200), multiple=False)  # 分類只要至少 32
    with pytest.raises(ValueError, match="至少要 32.*建議 224×224"):
        imagekit.check_backbone("densenet121", (16, 64), multiple=False)
    with pytest.raises(ValueError, match="必須是 32 的倍數.*目前是 200×224"):
        imagekit.check_backbone("resnet50", (200, 224), multiple=True)
    with pytest.raises(ValueError, match="不支援的骨幹網路「vgg16」"):
        imagekit.check_backbone("vgg16", (224, 224), multiple=False)


def test_pretrained_weights_prefers_local_file_and_checks_sha256(tmp_path, monkeypatch):
    monkeypatch.delenv(imagekit.WEIGHTS_MODE_ENV, raising=False)
    monkeypatch.setenv(imagekit.WEIGHTS_DIR_ENV, str(tmp_path))
    weights, source = imagekit.pretrained_weights("resnet50")
    assert weights == "imagenet" and source["downloaded"], "沒有檔案時交給 Keras 從網路下載"
    (tmp_path / imagekit.BACKBONES["resnet50"]["file"]).write_bytes(b"not weights")
    with pytest.raises(ValueError, match="SHA-256 與預期不同"):
        imagekit.pretrained_weights("resnet50")
    monkeypatch.setenv(imagekit.WEIGHTS_MODE_ENV, "random")
    assert imagekit.pretrained_weights("resnet50")[0] is None


def test_detection_targets_decode_back_to_the_same_boxes():
    labels = ["nodule", "organ"]
    boxes = [[{"label": "nodule", "bbox": [10.0, 12.0, 8.0, 6.0]}, {"label": "organ", "bbox": [30.0, 20.0, 24.0, 30.0]},
              {"label": "other", "bbox": [0.0, 0.0, 5.0, 5.0]}], []]
    t = imagekit.detection_targets(boxes, labels, (64, 64))
    assert t["heatmap"].shape == (2, 16, 16, 2) and t["size"].shape == t["offset"].shape == (2, 16, 16, 2)
    assert t["heatmap"][0].max() == 1.0 and t["heatmap"][1].max() == 0.0
    assert t["box_weight"][0].sum() == pytest.approx(256.0), "每張影像的權重總和＝格子數（以物件數平均）"
    assert t["heatmap_weight"][1].min() == 256.0
    found = imagekit.decode_detections(t["heatmap"][0], t["size"][0], t["offset"][0], (64, 64),
                                       max_boxes=5, threshold=0.99)
    assert sorted((b["class"], *np.round(b["bbox"], 4)) for b in found) == [
        (0, 10.0, 12.0, 8.0, 6.0), (1, 30.0, 20.0, 24.0, 30.0)]
    assert len(imagekit.decode_detections(t["heatmap"][0], t["size"][0], t["offset"][0], (64, 64),
                                          max_boxes=1, threshold=0.0)) == 1, "最多 max_boxes 個"


def test_detection_metrics():
    truth = [[{"class": 0, "bbox": [0, 0, 10, 10]}], [{"class": 1, "bbox": [5, 5, 10, 10]}]]
    perfect = [[{"class": 0, "score": 0.9, "bbox": [0, 0, 10, 10]}], [{"class": 1, "score": 0.8, "bbox": [5, 5, 10, 10]}]]
    assert imagekit.detection_metrics(perfect, truth, 2) == {"map50": 1.0, "mean_iou": 1.0, "precision": 1.0,
                                                             "recall": 1.0}
    nothing = imagekit.detection_metrics([[], []], truth, 2)
    assert nothing == {"map50": 0.0, "mean_iou": 0.0, "precision": None, "recall": 0.0}
    # 類別 0 先出現一個高分的誤報、再找到：AP = 0.5；類別 1 IoU 只有 0.14，沒找到
    mixed = [[{"class": 0, "score": 0.9, "bbox": [50, 50, 10, 10]}, {"class": 0, "score": 0.5, "bbox": [0, 0, 10, 10]}],
             [{"class": 1, "score": 0.8, "bbox": [10, 10, 10, 10]}]]
    out = imagekit.detection_metrics(mixed, truth, 2)
    assert out["map50"] == pytest.approx(0.25) and out["precision"] == pytest.approx(1 / 3)
    assert out["recall"] == 0.5 and out["mean_iou"] == pytest.approx((1 + 25 / 175) / 2)


def test_weights_are_pinned_the_same_in_dockerfile_compliance_list_and_templates():
    """權重檔的檔名與 SHA-256：GPU 映像的 Dockerfile、授權清單的來源檔、範本三處一致。"""
    from pathlib import Path

    platform = Path(__file__).resolve().parents[2]
    dockerfile = (platform / "training" / "Dockerfile.gpu").read_text(encoding="utf-8")
    listed = (platform / "compliance" / "policy" / "model-weights.yaml").read_text(encoding="utf-8")
    for spec in imagekit.BACKBONES.values():
        assert f"{spec['sha256']} {spec['file']}" in dockerfile and f"/{spec['file']}\"" in dockerfile
        assert f"file: {spec['file']}" in listed and f"sha256: {spec['sha256']}" in listed
    assert "PRETRAINED_WEIGHTS_DIR=/opt/keras-weights" in dockerfile
    assert imagekit.DEFAULT_WEIGHTS_DIR == "/opt/keras-weights"
