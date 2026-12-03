"""招標六-4、六-5：訓練報表列出影像前處理（Resize）與資料增強各項；結構式訓練不列。"""
from app.training.report import augmentation_text, build, resize_text


def _run(config: dict) -> dict:
    return {"id": 7, "name": "x", "kind": config["kind"], "executor": "template", "seed": 123, "config": config,
            "metrics": {}, "artifacts": {}, "dataset_version_id": 1, "created_by": "pi01"}


IMAGE = {"kind": "image_classification", "split": {"train": 0.6, "validation": 0.2, "test": 0.2},
         "image": {"resize": [224, 224], "labels": ["a", "b"]},
         "augmentation": {"rotation_range": 15, "width_shift_range": 0.1, "height_shift_range": 0.1, "shear_range": 0,
                          "zoom_range": 0.1, "horizontal_flip": True, "vertical_flip": False},
         "hyperparameters": {"backbone": "simple", "augmentation_copies": 2}}


def test_texts():
    assert resize_text(IMAGE) == "224×224（高×寬，像素）"
    text = augmentation_text(IMAGE)
    assert text.startswith("每張影像的增強份數 2、")
    for part in ("旋轉角度範圍（度） 15", "寬度位移比例 0.1", "長度位移比例 0.1", "Shear 角度範圍（度） 0",
                 "Zoom 比例範圍 0.1", "水平翻轉 是", "垂直翻轉 否"):
        assert part in text
    no_aug = IMAGE | {"hyperparameters": {"augmentation_copies": 0}}
    assert "每張影像的增強份數 0（0 代表不增強）" in augmentation_text(no_aug)
    assert resize_text({"kind": "tabular_classification"}) is None
    assert augmentation_text({"kind": "tabular_classification"}) is None


def test_report_lists_preprocess_for_images_only():
    html = build(run=_run(IMAGE), charts=None, generated_by="pi01")
    assert "影像前處理（Resize）</th><td>224×224（高×寬，像素）" in html
    assert "資料增強</th><td>每張影像的增強份數 2、旋轉角度範圍（度） 15" in html
    tabular = {"kind": "tabular_classification", "split": {"train": 0.6, "validation": 0.2, "test": 0.2},
               "tabular": {"dataset_id": 1, "target": "y", "features": ["a"], "algorithm": "random_forest"},
               "hyperparameters": {}}
    html = build(run=_run(tabular), charts=None, generated_by="pi01")
    assert "影像前處理" not in html and "資料增強" not in html
