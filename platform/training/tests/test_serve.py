"""推論服務：真的模型（結構式範本、Keras 影像範本、fake-trainer）經 HTTP 介面預測。"""
import json

import pytest
from fastapi.testclient import TestClient

from conftest import SPLIT, run_template
from trainer import serve
from trainer.fake_trainer import fake_train

TOKEN = {"X-Admin-Token": "t0ken"}


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setenv("INFERENCE_ADMIN_TOKEN", "t0ken")
    serve._models.clear()
    return TestClient(serve.app)


def push(client, model_id, out, *, schema=None, model="model.pkl"):
    files = {"model": ("m", (out / model).read_bytes())}
    if (out / "preprocess.pkl").exists():
        files["preprocess"] = ("p", (out / "preprocess.pkl").read_bytes())
    data = {"card": (out / "model_card.json").read_text()}
    if schema:
        data["schema"] = schema
    response = client.put(f"/admin/models/{model_id}", headers=TOKEN, files=files, data=data)
    assert response.status_code == 200, response.text


def test_tabular_model_predicts_raw_csv_and_keeps_rows(client, tabular_dataset, synth, tmp_path):
    config = {"version": 1, "kind": "tabular_classification", "seed": 1, "split": SPLIT, "hyperparameters": {},
              "tabular": {"target": "diagnosis", "features": ["age", "bmi", "glucose"],
                          "steps": [{"id": "scale_standard", "columns": ["age"]}], "algorithm": "random_forest"}}
    run_template("tabular_classification", config, tabular_dataset, tmp_path / "out")
    push(client, 1, tmp_path / "out", schema=(synth / "tabular" / "schema.json").read_text())
    csv = (synth / "tabular" / "cohort_02.csv").read_bytes()
    answer = client.post("/models/1/predict/tabular", headers=TOKEN, content=csv).json()
    assert len(answer["predictions"]) == 100
    import pandas as pd

    missing = pd.read_csv(__import__("io").BytesIO(csv)).glucose.isna()
    assert [p is None for p in answer["predictions"]] == list(missing), "只有特徵缺值的列沒有預測"
    assert all((p is None) == (n is not None) for p, n in zip(answer["predictions"], answer["notes"]))
    # 沒有目標欄也可以
    frame = pd.read_csv(__import__("io").BytesIO(csv)).drop(columns=["diagnosis"])
    no_target = client.post("/models/1/predict/tabular", headers=TOKEN, content=frame.to_csv(index=False).encode())
    assert no_target.status_code == 200 and len(no_target.json()["predictions"]) == 100
    # 只給特徵欄（線上推論的用法）也可以；病歷號等沒用到的必填欄位不需要
    only = frame[["age", "bmi", "glucose"]].head(5)
    answer = client.post("/models/1/predict/tabular", headers=TOKEN, content=only.to_csv(index=False).encode())
    assert answer.status_code == 200, answer.text
    assert len(answer.json()["predictions"]) == 5
    missing = client.post("/models/1/predict/tabular", headers=TOKEN,
                          content=frame[["age", "bmi"]].head(2).to_csv(index=False).encode())
    assert missing.status_code == 422 and "glucose" in missing.json()["detail"]
    # 缺特徵欄或不合規格則回 422
    bad = client.post("/models/1/predict/tabular", headers=TOKEN, content=b"foo\n1\n")
    assert bad.status_code == 422


@pytest.mark.keras
def test_impute_model_predicts_every_row_even_with_blank_required_columns(client, tabular_dataset, synth, tmp_path):
    """使用性測試第二輪：補值的模型對缺值的列也預測（必填的 age 空白也可以），說明欄寫出補了什麼。"""
    config = {"version": 1, "kind": "tabular_classification", "seed": 1, "split": SPLIT, "hyperparameters": {},
              "tabular": {"target": "diagnosis", "features": ["age", "smoker", "glucose"], "steps": [],
                          "algorithm": "logistic_regression", "missing": "impute"}}
    run_template("tabular_classification", config, tabular_dataset, tmp_path / "out")
    push(client, 1, tmp_path / "out", schema=(synth / "tabular" / "schema.json").read_text())
    csv = b"age,smoker,glucose\n60,current,100\n,never,\n55,,90\n"
    answer = client.post("/models/1/predict/tabular", headers=TOKEN, content=csv)
    assert answer.status_code == 200, answer.text
    body = answer.json()
    assert all(p is not None for p in body["predictions"]) and all(p is not None for p in body["probabilities"])
    assert body["notes"][0] is None
    assert body["notes"][1].startswith("age 缺值，已用訓練資料的中位數") and "glucose 缺值" in body["notes"][1]
    assert body["notes"][2].startswith("smoker 缺值，已用訓練資料的最常見的值「") and body["notes"][2].endswith("」補上")


def test_keras_classification_model_predicts_dicom(client, classification_dataset, synth, tmp_path):
    config = {"version": 1, "kind": "image_classification", "seed": 3, "split": SPLIT,
              "image": {"resize": [32, 32], "labels": ["CT", "MR"]}, "augmentation": {},
              "hyperparameters": {"epochs": 1}}
    run_template("image_classification", config, classification_dataset, tmp_path / "out")
    push(client, 2, tmp_path / "out", model="model.h5")
    files = sorted((synth / "dicom").rglob("*.dcm"))[:9]
    response = client.post("/models/2/predict/images", headers=TOKEN,
                           files=[("files", (p.name, p.read_bytes())) for p in files],
                           data={"formats": json.dumps(["dicom"] * 9)})
    results = response.json()["results"]
    assert len(results) == 9 and all(r["label"] in ("CT", "MR") and r["preview"].startswith("data:image/png")
                                     for r in results)


@pytest.mark.keras
def test_fake_h5_detection_and_segmentation_serve(client, synth, tmp_path):
    for model_id, kind in ((3, "image_detection"), (4, "image_segmentation")):
        out = tmp_path / kind
        fake_train({"version": 1, "kind": kind, "seed": 1, "split": SPLIT,
                    "image": {"resize": [32, 32], "labels": ["a", "b"]}},
                   {"items": [{"id": f"i{k}", "files": {}} for k in range(5)]}, out)
        push(client, model_id, out, model="model.h5")
        path = next((synth / "nifti").glob("*_image.nii.gz"))
        response = client.post(f"/models/{model_id}/predict/images", headers=TOKEN,
                               files=[("files", (path.name, path.read_bytes()))], data={"formats": '["nifti"]'})
        results = response.json()["results"]
        assert len(results) > 1 and "fake-trainer" in results[0]["note"], "立體影像每張切片一筆"


@pytest.mark.keras
def test_service_loads_several_keras_models_in_one_process(client, tmp_path):
    for model_id in (11, 12, 13):
        out = tmp_path / str(model_id)
        fake_train({"version": 1, "kind": "image_classification", "seed": model_id, "split": SPLIT,
                    "image": {"resize": [16, 16], "labels": ["a", "b"]}},
                   {"items": [{"id": f"i{k}", "files": {}} for k in range(5)]}, out)
        push(client, model_id, out, model="model.h5")
    assert client.get("/healthz").json()["models"] == [11, 12, 13]


def test_admin_token_and_unknown_model(client):
    assert client.post("/models/1/predict/tabular", content=b"a\n1\n").status_code == 401
    assert client.post("/models/1/predict/tabular", headers={"X-Admin-Token": "nope"}, content=b"").status_code == 401
    response = client.post("/models/99/predict/tabular", headers=TOKEN, content=b"a\n1\n")
    assert response.status_code == 404 and response.json()["detail"]["code"] == "model_not_loaded"


@pytest.mark.keras
@pytest.mark.parametrize("kind,fixture,labels,backbone", [
    ("image_detection", "detection_dataset", ["nodule", "organ"], "resnet50"),
    ("image_detection", "detection_dataset", ["nodule", "organ"], "simple"),
    ("image_segmentation", "segmentation_dataset", ["class_1", "class_2"], "efficientnetb0"),
    ("image_classification", "classification_dataset", ["CT", "MR"], "densenet121"),
])
def test_keras_image_models_serve(kind, fixture, labels, backbone, client, synth, tmp_path, request, monkeypatch):
    """預訓練骨幹（偵測是 CenterNet 的 heatmap／size／offset）與舊的 simple 模型（偵測是固定位置的 box／label）
    都能由推論服務預測。預訓練骨幹以隨機初始化訓練（只檢查流程）。"""
    import os

    config = {"version": 1, "kind": kind, "seed": 3, "split": SPLIT,
              "image": {"resize": [64, 64], "labels": labels}, "augmentation": {},
              "hyperparameters": {"epochs": 1, "freeze_epochs": 1, "backbone": backbone, "score_threshold": 0.01}}
    run_template(kind, config, request.getfixturevalue(fixture), tmp_path / "out",
                 env={**os.environ, "PRETRAINED_WEIGHTS": "random"})
    push(client, 5, tmp_path / "out", model="model.h5")
    files = sorted((synth / "dicom").rglob("*.dcm"))[:3]
    response = client.post("/models/5/predict/images", headers=TOKEN,
                           files=[("files", (p.name, p.read_bytes())) for p in files],
                           data={"formats": json.dumps(["dicom"] * 3)})
    assert response.status_code == 200, response.text
    results = response.json()["results"]
    assert len(results) == 3
    if kind == "image_detection":
        assert all(isinstance(r["boxes"], list) for r in results)
        for box in (b for r in results for b in r["boxes"]):
            assert box["label"] in labels and 0 <= box["score"] <= 1 and len(box["bbox"]) == 4
        if backbone != "simple":
            assert all(1 <= len(r["boxes"]) <= 5 for r in results), "門檻 0.01：至少一個方框，最多 max_boxes 個"
    elif kind == "image_segmentation":
        assert all(set(r["mask"]) == {"background", *labels} for r in results)
        assert all(abs(sum(r["mask"].values()) - 1) < 1e-3 for r in results)
        # 有前景像素的切片附上疊圖（PNG），全背景的切片不附
        for r in results:
            assert ("overlay" in r) == (r["mask"]["background"] < 1)
            if "overlay" in r:
                assert r["overlay"].startswith("data:image/png;base64,")
    else:
        assert all(r["label"] in labels for r in results)


def test_overlay_colours_foreground_and_skips_empty_masks():
    import base64
    import io

    import numpy as np
    from PIL import Image
    from trainer.predict import OVERLAY_COLORS, _overlay

    assert _overlay(np.zeros((4, 4), dtype=int)) is None
    mask = np.zeros((4, 4), dtype=int)
    mask[0, 0], mask[1, 1] = 1, 2
    png = Image.open(io.BytesIO(base64.b64decode(_overlay(mask).split(",", 1)[1])))
    pixels = np.asarray(png)
    assert png.mode == "RGBA" and pixels.shape == (4, 4, 4)
    assert tuple(pixels[0, 0]) == OVERLAY_COLORS[0] and tuple(pixels[1, 1]) == OVERLAY_COLORS[1]
    assert pixels[3, 3, 3] == 0


def test_only_recent_models_stay_loaded_and_evicted_reports_not_loaded(client, tabular_dataset, synth, tmp_path, monkeypatch):
    """超過上限時移出最久沒用的模型；被移出的模型回 model_not_loaded（平台 API 會重新推送）。"""
    monkeypatch.setattr(serve, "MAX_MODELS", 2)
    config = {"version": 1, "kind": "tabular_classification", "seed": 1, "split": SPLIT, "hyperparameters": {},
              "tabular": {"target": "diagnosis", "features": ["age", "bmi", "glucose"], "steps": [],
                          "algorithm": "random_forest"}}
    run_template("tabular_classification", config, tabular_dataset, tmp_path / "out")
    schema = (synth / "tabular" / "schema.json").read_text()
    csv = (synth / "tabular" / "cohort_02.csv").read_bytes()
    push(client, 1, tmp_path / "out", schema=schema)
    push(client, 2, tmp_path / "out", schema=schema)
    assert client.post("/models/1/predict/tabular", headers=TOKEN, content=csv).status_code == 200  # 1 變成最近用過
    push(client, 3, tmp_path / "out", schema=schema)  # 移出最久沒用的 2
    assert sorted(serve._models) == [1, 3]
    gone = client.post("/models/2/predict/tabular", headers=TOKEN, content=csv)
    assert gone.status_code == 404 and gone.json()["detail"]["code"] == "model_not_loaded"
