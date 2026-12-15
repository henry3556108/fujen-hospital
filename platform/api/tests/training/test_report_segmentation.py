"""G3-22：影像分割報告的「預測與標註比較」並排圖。"""
from app.training import report

PNG = "iVBORw0KGgo="


def test_segmentation_examples_render_three_images_per_row():
    charts = {"subset": "test", "rows": 138, "labels": ["tumor"], "colors": ["#e63946"],
              "segmentation_examples": [{"group": "SYN-42-1004", "dice": 0.812, "image": PNG, "truth": PNG,
                                         "predicted": PNG}]}
    html = report._charts(charts, "")
    assert "預測與標註比較" in html and "（138 張切片）" in html
    assert html.count('src="data:image/png;base64,') == 3
    assert "SYN-42-1004" in html and "Dice 0.81" in html and "tumor" in html


def test_segmentation_without_examples_explains_and_rejects_non_base64():
    assert "沒有含標註範圍的切片" in report._charts({"subset": "test", "rows": 3, "segmentation_examples": []}, "")
    bad = {"subset": "test", "rows": 1, "segmentation_examples": [
        {"group": "<b>x</b>", "dice": None, "image": '"><script>', "truth": PNG, "predicted": PNG}]}
    html = report._charts(bad, "")
    assert "<script>" not in html and "<b>x</b>" not in html and html.count("data:image/png") == 2
