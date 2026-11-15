"""結構式進階：推論結果的「主要因素」欄、報表的 SHAP 與學習曲線、新演算法的設定。"""
import csv
import io

import pytest

from app.training import config as cfg
from app.training import report
from app.training.service import _tabular_result, factors_text

FACTORS = [{"feature": "age", "value": "72", "direction": "up", "impact": 0.3},
           {"feature": "glucose", "value": "103.8", "direction": "down", "impact": -0.1, "missing": True}]


def rows_of(data: bytes) -> list[list[str]]:
    return list(csv.reader(io.StringIO(data.decode())))


def test_binary_factors_are_written_in_plain_language_before_the_prediction_column():
    answer = {"predictions": ["1", None], "notes": [None, "特徵含缺值，無法預測"], "probabilities": [0.8, None],
              "explanations": [FACTORS, None]}
    data, _ = _tabular_result(["id"], [["a"], ["b"]], answer, target="diagnosis", positive="1")
    rows = rows_of(data)
    assert rows[0] == ["id", "prediction_positive_probability", "prediction_factors", "prediction",
                       "prediction_probability", "prediction_note"], "最後三欄不變"
    assert rows[1][2] == "age 72 → 提高 diagnosis＝1 的機率；glucose 缺值（以 103.8 計算） → 降低 diagnosis＝1 的機率"
    assert rows[2][2] == "", "無法預測的列沒有主要因素"


def test_multiclass_and_regression_factor_wording():
    assert factors_text(FACTORS[:1], "b", target="smoker", positive=None, classify=True) == "age 72 → 支持預測為「b」"
    assert factors_text(FACTORS[:1], 130.2, target="sbp", positive=None, classify=False) == "age 72 → 使預測的 sbp 升高"
    assert factors_text(None, "1", target="x", positive="1", classify=True) == ""


def test_old_models_without_explanations_keep_the_same_columns():
    data, _ = _tabular_result(["id"], [["a"]], {"predictions": [1.5], "notes": [None]}, target="sbp", classify=False)
    assert rows_of(data)[0] == ["id", "prediction", "prediction_note"]


def test_report_draws_shap_and_learning_curve():
    charts = {"subset": "test", "rows": 2, "shap": {
        "method": "tree", "output": "probability", "class": "1", "rows": 2, "partial": False,
        "items": [{"feature": "age", "mean_abs": 0.2, "points": [[0.3, 1.0], [-0.1, 0.0]]},
                  {"feature": "sex", "mean_abs": 0.05, "points": [[0.05, None], [-0.05, None]]}]},
        "learning_curve": {"metric": "auc", "method": "holdout", "reading": "more_data",
                           "points": [{"size": 10, "train": 1.0, "validation": 0.7},
                                      {"size": 20, "train": 0.95, "validation": 0.8}]}}
    html = report._charts(charts, "diagnosis")
    assert "SHAP" in html and "age（0.2）" in html and html.count("<circle") == 4
    assert "學習曲線" in html and "再增加資料可能讓模型更好" in html


@pytest.mark.parametrize("kind", cfg.TABULAR_KINDS)
def test_every_algorithm_has_a_name_and_help(kind):
    for name, params in cfg.ALGORITHMS[kind].items():
        assert name in report.ALGORITHM_NAMES
        for param in params:
            assert param in cfg.PARAM_HELP
