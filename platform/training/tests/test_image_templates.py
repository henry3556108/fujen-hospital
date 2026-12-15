"""影像範本：TC-B05-01（分類、分割、偵測）、TC-B05-04（重現）、TC-B05-06（H5 平台外可載入）。

每個訓練測試都以兩種 Keras 後端各跑一次：tensorflow（預設）與 torch（備案）。開發環境只裝 TensorFlow CPU，
torch 的測試會跳過；GPU 映像內兩種都有（platform/training/scripts/test-gpu-image.sh）。

預訓練骨幹（densenet121、efficientnetb0、resnet50）的測試預設以隨機初始化執行（PRETRAINED_WEIGHTS=random），
只檢查流程；TEST_REAL_WEIGHTS=1 時改用 PRETRAINED_WEIGHTS_DIR 內的 ImageNet 權重（GPU 映像內建）。
"""
import importlib.util
import json
import os
import subprocess
import sys

import numpy as np
import pytest

from conftest import SPLIT, run_template

pytestmark = pytest.mark.keras
AUGMENT = {"rotation_range": 10, "width_shift_range": 0.1, "height_shift_range": 0.1, "shear_range": 5,
           "zoom_range": 0.1, "horizontal_flip": True, "vertical_flip": False}
NO_TORCH = importlib.util.find_spec("torch") is None
# Keras 3.15.1 的 torch 後端訓練分割範本（Conv → MaxPooling → … → Concatenate）時，反向傳播出錯
# 「grad_input must be contiguous」；CPU、GPU、關掉決定性運算都一樣，是 Keras／PyTorch 的問題。
# torch 後端只是備案：分割在 torch 後端預期失敗（strict：上游修好時這裡會提醒拿掉）。
TORCH_SEGMENTATION = pytest.mark.xfail(strict=True, reason="Keras 3.15.1 torch 後端：grad_input must be contiguous")


def _known_torch_failure(request, kind: str, backend: dict) -> None:
    if kind == "image_segmentation" and backend["KERAS_BACKEND"] == "torch":
        request.applymarker(TORCH_SEGMENTATION)


@pytest.fixture(params=["tensorflow", pytest.param("torch", marks=pytest.mark.skipif(
    NO_TORCH, reason="未安裝 PyTorch（GPU 映像內才有）"))])
def backend(request) -> dict[str, str]:
    """範本子程序的環境變數：指定 Keras 後端。"""
    return {**os.environ, "KERAS_BACKEND": request.param}


REAL_WEIGHTS = os.environ.get("TEST_REAL_WEIGHTS") == "1"
SCRIPTS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts")
LABELS = {"image_classification": ("classification_dataset", ["CT", "MR"]),
          "image_segmentation": ("segmentation_dataset", ["class_1", "class_2"]),
          "image_detection": ("detection_dataset", ["nodule", "organ"])}
DEFAULT_BACKBONE = {"image_classification": "densenet121", "image_segmentation": "resnet50",
                    "image_detection": "resnet50"}


def pretrained(env: dict) -> dict:
    """預訓練骨幹的子程序環境：沒有指定真的權重時隨機初始化（快、不需要權重檔與網路）。"""
    return env if REAL_WEIGHTS else {**env, "PRETRAINED_WEIGHTS": "random"}


def config(kind, *, seed=11, labels=None, augmentation=None, resize=(32, 32), **hyper):
    return {"version": 1, "kind": kind, "seed": seed, "split": SPLIT,
            "image": {"resize": list(resize), "labels": labels},
            "augmentation": augmentation if augmentation is not None else AUGMENT,
            "hyperparameters": {"epochs": 2, "batch_size": 8, **hyper}}


def test_tc_b05_01_image_classification_trains(classification_dataset, tmp_path, backend):
    card = run_template("image_classification", config("image_classification", labels=["CT", "MR"], epochs=6),
                        classification_dataset, tmp_path / "out", env=backend)
    assert card["format"] == "h5" and card["label_names"] == ["CT", "MR"]
    assert card["keras_backend"] == backend["KERAS_BACKEND"] and card["device"]
    assert card["metrics"]["samples"] == {"train": 60, "validation": 20, "test": 20}
    assert card["metrics"]["training_samples"] == 120, "原始 60 筆＋增強 60 筆"
    test = card["metrics"]["test"]
    assert "accuracy" in test and ("sensitivity" in test or "specificity" in test), "二分類補敏感度、特異度"
    if "sensitivity" in test and "specificity" in test:
        assert 0 <= test["auc"] <= 1 and test["roc"]["positive"] == "MR"
        assert len(test["roc"]["fpr"]) == len(test["roc"]["tpr"]) <= 200
    charts = json.loads((tmp_path / "out" / "charts.json").read_text())
    assert charts["subset"] == "test" and charts["confusion_matrix"]["labels"] == ["CT", "MR"]
    assert sum(map(sum, charts["confusion_matrix"]["matrix"])) == 20
    splits = json.loads((tmp_path / "out" / "splits.json").read_text())
    groups = splits["groups"]
    assert len(groups["train"]) == 12 and len(groups["validation"]) == len(groups["test"]) == 4
    assert not set(groups["train"]) & set(groups["test"]), "同一研究不會同時在訓練與測試"


def test_tc_b05_01_image_segmentation_trains(segmentation_dataset, tmp_path, backend, request):
    _known_torch_failure(request, "image_segmentation", backend)
    card = run_template("image_segmentation", config("image_segmentation", labels=["class_1", "class_2"]),
                        segmentation_dataset, tmp_path / "out", env=backend)
    assert card["label_names"] == ["class_1", "class_2"]
    assert set(card["metrics"]["test"]) == {"pixel_accuracy", "dice"}
    assert card["model"] == {"backbone": "simple", "title": "簡易卷積網路（simple）", "pretrained": None}, \
        "舊設定沒有 backbone：沿用原本的小模型"
    assert all(card["metrics"]["samples"][k] > 0 for k in ("train", "validation", "test"))
    charts = json.loads((tmp_path / "out" / "charts.json").read_text())
    assert charts["subset"] == "test" and charts["labels"] == ["class_1", "class_2"]
    examples = charts["segmentation_examples"]
    assert 1 <= len(examples) <= 4, "G3-22：測試集挑幾張有標註的切片做預測／標註並排"
    assert all(set(e) >= {"group", "dice", "image", "truth", "predicted"} for e in examples)


def test_tc_b05_01_image_detection_trains(detection_dataset, tmp_path, backend):
    card = run_template("image_detection", config("image_detection", labels=["nodule", "organ"]),
                        detection_dataset, tmp_path / "out", env=backend)
    assert card["max_boxes"] == 5 and card["metrics"]["samples"] == {"train": 5, "validation": 5, "test": 5}
    assert 0 <= card["metrics"]["test"]["mean_iou"] <= 1


@pytest.mark.parametrize("kind,fixture,labels", [
    ("image_classification", "classification_dataset", ["CT", "MR"]),
    ("image_segmentation", "segmentation_dataset", ["class_1", "class_2"]),
    ("image_detection", "detection_dataset", ["nodule", "organ"]),
])
def test_tc_b05_04_same_data_config_seed_reproduces(kind, fixture, labels, tmp_path, request, backend):
    """同一台機器（同一張 GPU 或 CPU）重跑 3 次：指標與權重逐位元相同。"""
    _known_torch_failure(request, kind, backend)
    data = request.getfixturevalue(fixture)
    cards = [run_template(kind, config(kind, labels=labels), data, tmp_path / f"run{i}", env=backend)
             for i in range(3)]
    assert cards[0]["metrics"] == cards[1]["metrics"] == cards[2]["metrics"], "指標差異 0"
    weights = [_weights(tmp_path / f"run{i}" / "model.h5") for i in range(3)]
    assert all(np.array_equal(a, b) for a, b in zip(weights[0], weights[1]))
    assert all(np.array_equal(a, b) for a, b in zip(weights[0], weights[2])), "權重逐位元相同"
    other = _weights_of(run_template, kind, config(kind, labels=labels, seed=12), data, tmp_path / "other", backend)
    assert any(not np.array_equal(a, b) for a, b in zip(weights[0], other)), "換種子結果不同"


def pretrained_config(kind, backbone, **hyper):
    return config(kind, labels=LABELS[kind][1], resize=(64, 64), backbone=backbone,
                  **{"epochs": 2, "freeze_epochs": 1, **hyper})


@pytest.mark.parametrize("kind,backbone", [
    ("image_classification", "densenet121"), ("image_classification", "efficientnetb0"),
    ("image_classification", "resnet50"), ("image_segmentation", "resnet50"),
    ("image_segmentation", "efficientnetb0"), ("image_detection", "resnet50"), ("image_detection", "densenet121"),
])
def test_pretrained_backbone_trains_and_loads_outside_platform(kind, backbone, tmp_path, request, backend):
    """預訓練骨幹：訓練、模型卡記錄骨幹與權重來源、H5 只含 Keras 內建層，平台外只用 keras 載入並預測。"""
    _known_torch_failure(request, kind, backend)
    data = request.getfixturevalue(LABELS[kind][0])
    card = run_template(kind, pretrained_config(kind, backbone), data, tmp_path / "out", env=pretrained(backend))
    model = card["model"]
    assert model["backbone"] == backbone and card["hyperparameters"]["backbone"] == backbone
    assert model["pretrained"]["weights"] == ("imagenet" if REAL_WEIGHTS else "random")
    if REAL_WEIGHTS:
        assert not model["pretrained"].get("downloaded"), "權重來自映像內建的檔案，不是從網路下載"
    test = card["metrics"]["test"]
    expected = {"image_classification": {"accuracy"}, "image_segmentation": {"pixel_accuracy", "dice"},
                "image_detection": {"map50", "mean_iou", "precision", "recall"}}[kind]
    assert expected <= set(test)
    if kind == "image_detection":
        assert card["detection"] == {"decoder": "centernet", "stride": 4, "score_threshold": 0.3,
                                     "outputs": ["heatmap", "size", "offset"]}
    from trainer.predict import h5_reason
    assert h5_reason(tmp_path / "out" / "model.h5") is None, "只用 Keras 內建層，平台可以部署"
    result = subprocess.run([sys.executable, os.path.join(SCRIPTS, "load_exported_models.py"),
                             str(tmp_path / "out" / "model.h5")], capture_output=True, text=True, cwd=tmp_path,
                            env={**os.environ, "KERAS_BACKEND": "tensorflow"})
    assert result.returncode == 0, result.stdout + result.stderr[-3000:]
    info = json.loads(result.stdout.splitlines()[0])
    assert info["ok"] and info["input"] == [None, 64, 64, 1]
    if kind == "image_detection":
        assert info["outputs"] == {"heatmap": [2, 16, 16, 2], "size": [2, 16, 16, 2], "offset": [2, 16, 16, 2]}
        assert len(info["boxes"]) == 3
    elif kind == "image_segmentation":
        assert info["outputs"] == [2, 64, 64, 3]
    else:
        assert info["outputs"] == [2, 2]


@pytest.mark.parametrize("kind", list(DEFAULT_BACKBONE))
def test_tc_b05_04_pretrained_backbone_reproduces(kind, tmp_path, request, backend):
    """預訓練骨幹（各種類的預設骨幹）同一台機器重跑 3 次：指標與權重逐位元相同。"""
    _known_torch_failure(request, kind, backend)
    data = request.getfixturevalue(LABELS[kind][0])
    cfg = pretrained_config(kind, DEFAULT_BACKBONE[kind])
    cards = [run_template(kind, cfg, data, tmp_path / f"run{i}", env=pretrained(backend)) for i in range(3)]
    assert cards[0]["metrics"] == cards[1]["metrics"] == cards[2]["metrics"], "指標差異 0"
    weights = [_weights(tmp_path / f"run{i}" / "model.h5") for i in range(3)]
    assert all(np.array_equal(a, b) for a, b in zip(weights[0], weights[1]))
    assert all(np.array_equal(a, b) for a, b in zip(weights[0], weights[2])), "權重逐位元相同"
    assert len({c["model_sha256"] for c in cards}) == 1, "模型檔逐位元相同"


def test_pretrained_backbone_rejects_unusable_resize(segmentation_dataset, tmp_path):
    """預訓練骨幹的分割：Resize 不是 32 的倍數時，錯誤訊息說明怎麼改。"""
    from conftest import TEMPLATES
    cfg = tmp_path / "c.json"
    cfg.write_text(json.dumps(config("image_segmentation", labels=["class_1"], resize=(48, 48), backbone="resnet50")))
    result = subprocess.run([sys.executable, str(TEMPLATES / "image_segmentation.py"), "--config", str(cfg),
                             "--data", str(segmentation_dataset), "--out", str(tmp_path / "o")],
                            capture_output=True, text=True, cwd=TEMPLATES)
    assert result.returncode != 0 and "必須是 32 的倍數" in result.stderr


def _weights(path):
    import h5py

    out = []
    with h5py.File(path, "r") as f:
        f["model_weights"].visititems(lambda name, obj: out.append(np.array(obj)) if isinstance(obj, h5py.Dataset) else None)
    assert out
    return out


def _weights_of(run, kind, cfg, data, out, env):
    run(kind, cfg, data, out, env=env)
    return _weights(out / "model.h5")


def test_label_selection_limits_training_images(classification_dataset, tmp_path):
    """Label 選擇：只選一種 Label 時無法訓練分類，錯誤訊息清楚。"""
    from conftest import TEMPLATES
    cfg = tmp_path / "c.json"
    cfg.write_text(json.dumps(config("image_classification", labels=["CT"])))
    result = subprocess.run([sys.executable, str(TEMPLATES / "image_classification.py"), "--config", str(cfg),
                             "--data", str(classification_dataset), "--out", str(tmp_path / "o")],
                            capture_output=True, text=True, cwd=TEMPLATES)
    assert result.returncode != 0 and "至少需要 2 種 Label" in result.stderr


@pytest.mark.parametrize("kind,fixture,labels", [
    ("image_classification", "classification_dataset", ["CT", "MR"]),
    ("image_detection", "detection_dataset", ["nodule", "organ"]),
])
def test_tc_b05_06_h5_loads_outside_platform(kind, fixture, labels, tmp_path, request, backend):
    """只用 keras 載入（不 import 任何平台程式、不需自訂物件）並預測。
    載入一律用預設的 TensorFlow 後端：torch 後端訓練出的 H5 也要能被推論服務（TensorFlow）讀取。"""
    run_template(kind, config(kind, labels=labels), request.getfixturevalue(fixture), tmp_path / "out", env=backend)
    script = (
        "import sys, numpy as np, keras\n"
        "model = keras.models.load_model(sys.argv[1])\n"
        "out = model.predict(np.zeros((2, 32, 32, 1), dtype='float32'), verbose=0)\n"
        "shapes = {k: v.shape for k, v in out.items()} if isinstance(out, dict) else out.shape\n"
        "print('SHAPES', shapes)\n"
        "assert not any(m.split('.')[0] in ('trainer', 'runtime', 'imagekit', 'tabular') for m in sys.modules)\n")
    result = subprocess.run([sys.executable, "-c", script, str(tmp_path / "out" / "model.h5")],
                            capture_output=True, text=True, cwd=tmp_path,
                            env={**os.environ, "KERAS_BACKEND": "tensorflow"})
    assert result.returncode == 0, result.stderr[-3000:]
    assert "SHAPES" in result.stdout
