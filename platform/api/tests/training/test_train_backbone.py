"""影像的骨幹網路（選項型超參數）：目錄的描述、驗證、與 Resize 的搭配、舊設定、報表的模型說明。"""
import pytest

from app.training import config as cfg
from app.training.report import build, image_model_text
from tests.training.conftest_training import setting_body


def _image(kind: str, **hyper) -> dict:
    body = setting_body(kind)["config"]
    return body | {"hyperparameters": {**body.get("hyperparameters", {}), **hyper}}


def test_catalogue_describes_backbone_as_a_choice_with_plain_help():
    kinds = {k["kind"]: k for k in cfg.catalogue()["kinds"]}
    for kind, default in (("image_classification", "densenet121"), ("image_segmentation", "resnet50"),
                          ("image_detection", "resnet50")):
        spec = next(p for p in kinds[kind]["hyperparameters"] if p["name"] == "backbone")
        assert spec["type"] == "choice" and spec["default"] == default
        assert spec["minimum"] is None and spec["maximum"] is None and not spec["advanced"]
        assert [c["value"] for c in spec["choices"]][0] == default
        assert {c["value"] for c in spec["choices"]} == {"densenet121", "efficientnetb0", "resnet50", "simple"}
        assert all(c["title"] for c in spec["choices"]) and "ImageNet" in spec["help"]
        numbers = [p for p in kinds[kind]["hyperparameters"] if p["type"] != "choice"]
        assert all(p["type"] in ("int", "float") for p in numbers)
    detection = {p["name"] for p in kinds["image_detection"]["hyperparameters"]}
    assert {"max_boxes", "score_threshold", "freeze_epochs"} <= detection


def test_backbone_is_validated_and_filled_with_the_kind_default():
    out = cfg.normalise(_image("image_classification"))
    assert out["hyperparameters"]["backbone"] == "densenet121"
    assert cfg.normalise(out) == out, "正規化兩次結果相同"
    assert cfg.normalise(_image("image_segmentation"))["hyperparameters"]["backbone"] == "resnet50"
    assert cfg.normalise(_image("image_classification", backbone="simple"))["hyperparameters"]["backbone"] == "simple"
    for bad in ("vgg16", 3, ""):
        with pytest.raises(cfg.ConfigError, match="「骨幹網路」必須是以下其中之一"):
            cfg.normalise(_image("image_classification", backbone=bad))


@pytest.mark.parametrize("kind,resize,backbone,message", [
    ("image_classification", [16, 64], "densenet121", "至少要 32"),
    ("image_segmentation", [64, 48], "resnet50", "必須是 32 的倍數"),
    ("image_detection", [100, 100], "efficientnetb0", "必須是 32 的倍數"),
])
def test_pretrained_backbone_needs_a_usable_resize(kind, resize, backbone, message):
    config = _image(kind, backbone=backbone)
    config["image"] = {**config["image"], "resize": resize}
    with pytest.raises(cfg.ConfigError, match=message):
        cfg.normalise(config)
    config["hyperparameters"]["backbone"] = "simple"      # 簡易小模型沒有這個限制
    if kind != "image_segmentation":
        cfg.normalise(config)
    cfg.normalise({**config, "image": {**config["image"], "resize": [64, 96]},
                   "hyperparameters": {**config["hyperparameters"], "backbone": backbone}})


def test_report_names_the_backbone():
    assert image_model_text("image_classification", {"backbone": "densenet121"}) == \
        "卷積神經網路（Keras）：DenseNet121 骨幹（ImageNet 預訓練）＋分類"
    assert "U-Net" in image_model_text("image_segmentation", {"backbone": "resnet50"})
    assert "CenterNet" in image_model_text("image_detection", {"backbone": "efficientnetb0"})
    assert image_model_text("image_detection", {}) == "卷積神經網路（Keras）：簡易小模型（不預訓練）", "舊設定"
    run = {"id": 9, "name": "x", "kind": "image_classification", "executor": "template", "seed": 1,
           "config": {"kind": "image_classification", "split": {"train": 0.6, "validation": 0.2, "test": 0.2},
                      "hyperparameters": {"backbone": "efficientnetb0", "epochs": 20}},
           "metrics": {}, "artifacts": {}, "dataset_version_id": 1, "created_by": "pi01"}
    html = build(run=run, charts=None, generated_by="pi01")
    assert "EfficientNetB0 骨幹（ImageNet 預訓練）＋分類" in html and "backbone = efficientnetb0" in html
