"""smoke G2／G4B 的修正：顯示名稱（Target、類別、欄位）、依欄位切分、影響因素「欄位＝值」、小樣本 AUC 的結論。"""
import csv
import io

import pytest

from app.training import config as cfg
from app.training.report import positive_text, verdict
from app.training.service import _tabular_result, chance_phrase, factors_text

BASE = {"version": 1, "kind": "tabular_classification", "source": {"type": "tabular", "dataset_id": 1},
        "split": {"train": 0.8, "validation": 0, "test": 0.2}, "seed": 1,
        "tabular": {"target": "death_within_24m", "features": ["age", "afp"], "algorithm": "logistic_regression"}}

LABELS = {"target": "兩年內死亡", "classes": {"1": "兩年內死亡", "0": "兩年後仍存活"}, "columns": {"tumor_nodul": "腫瘤數目"}}


def test_column_split_is_normalised():
    body = BASE | {"validation": {"method": "kfold", "folds": 5, "split_by": "column", "split_column": " split "}}
    out = cfg.normalise(body)
    assert out["validation"] == {"method": "kfold", "folds": 5, "split_by": "column", "split_column": "split"}
    assert cfg.normalise(out) == out
    with pytest.raises(cfg.ConfigError, match="切分欄位"):
        cfg.normalise(BASE | {"validation": {"method": "holdout", "split_by": "column"}})
    with pytest.raises(cfg.ConfigError, match="只有「依欄位切分」"):
        cfg.normalise(BASE | {"validation": {"method": "holdout", "split_column": "split"}})
    with pytest.raises(cfg.ConfigError, match="不能同時是 Target 或特徵"):
        cfg.normalise(BASE | {"validation": {"method": "holdout", "split_by": "column", "split_column": "age"}})


def test_labels_are_kept_and_blank_labels_are_not_written():
    out = cfg.normalise(BASE | {"tabular": BASE["tabular"] | {"labels": LABELS | {"classes": {"1": "兩年內死亡", "0": " "}}}})
    assert out["tabular"]["labels"] == {"target": "兩年內死亡", "classes": {"1": "兩年內死亡"},
                                        "columns": {"tumor_nodul": "腫瘤數目"}}
    blank = cfg.normalise(BASE | {"tabular": BASE["tabular"] | {"labels": {"target": "", "columns": {}}}})
    assert "labels" not in blank["tabular"], "全部空白時與舊設定相同"
    with pytest.raises(cfg.ConfigError, match="不支援的顯示名稱設定"):
        cfg.normalise(BASE | {"tabular": BASE["tabular"] | {"labels": {"unit": "週"}}})


def test_chance_phrase():
    assert chance_phrase("death_within_24m", "1") == "death_within_24m＝1 的機率", "沒設顯示名稱時與先前相同"
    assert chance_phrase("death_within_24m", "1.0") == "death_within_24m＝1 的機率", "舊模型的 1.0 寫成 1"
    assert chance_phrase("death_within_24m", "1", {"target": "兩年內死亡"}) == "兩年內死亡＝1 的機率"
    assert chance_phrase("death_within_24m", "1.0", LABELS) == "兩年內死亡機率"


def test_factors_use_column_names_and_category_values():
    factors = [{"feature": "tumor_nodul", "value": "multinodular", "direction": "up", "impact": 0.6, "category": True},
               {"feature": "age", "value": "61", "direction": "down", "impact": -0.4}]
    assert factors_text(factors, "0", target="death_within_24m", positive="1", classify=True) == (
        "tumor_nodul＝multinodular → 提高 death_within_24m＝1 的機率；age 61 → 降低 death_within_24m＝1 的機率")
    assert factors_text(factors, "0", target="death_within_24m", positive="1", classify=True, labels=LABELS) == (
        "腫瘤數目＝multinodular → 提高 兩年內死亡機率；age 61 → 降低 兩年內死亡機率")


def test_result_note_uses_the_labels():
    answer = {"predictions": ["0"], "probabilities": [0.73]}
    data, extra = _tabular_result(["id"], [["a"]], answer, target="death_within_24m", positive="1", labels=LABELS)
    rows = list(csv.reader(io.StringIO(data.decode())))
    assert rows[1][-1] == "兩年內死亡機率 27%" and extra["positive_label"] == "1"


def test_small_samples_say_unstable_instead_of_reversed():
    """G4B-01：每折只有 4 位病人時，AUC 0.40 不說「比亂猜還差（請檢查設定）」。"""
    small = {"rows": {"train": 20, "validation": 0, "test": 5},
             "cv": {"method": "kfold", "folds": 5, "rows": 20, "auc": {"mean": 0.4, "std": 0.3, "values": [0.4] * 5}}}
    text = verdict("tabular_classification", small)
    assert text.startswith("樣本太少，指標不穩定（只用 4 人評估") and "請檢查" not in text
    large = {"rows": {"train": 800, "validation": 0, "test": 200},
             "cv": {"method": "kfold", "folds": 5, "rows": 800, "auc": {"mean": 0.4, "std": 0.03, "values": [0.4] * 5}}}
    assert verdict("tabular_classification", large).startswith("比亂猜還差")
    good = small | {"cv": small["cv"] | {"auc": {"mean": 0.8, "std": 0.2, "values": [0.8] * 5}}}
    assert verdict("tabular_classification", good) == "良好，但樣本太少，指標不穩定（只用 4 人評估）（AUC 0.80，5 折平均）"


def test_positive_text_with_labels():
    metrics = {"labels": {"positive": "1"}}
    assert "「death_within_24m＝1 的機率」" in positive_text(metrics, "death_within_24m")
    assert "「兩年內死亡機率」" in positive_text(metrics, "death_within_24m", LABELS)


def test_verdict_does_not_fall_back_to_the_training_auc():
    """G2-04：交叉驗證與測試集都算不出 AUC（少數類別太少）時，不拿訓練集 AUC 1.00 說「優秀」。"""
    metrics = {"rows": {"train": 20, "validation": 0, "test": 5},
               "cv": {"method": "kfold", "folds": 5, "rows": 20,
                      "accuracy": {"mean": 0.9, "std": 0.1, "values": [0.9] * 5},
                      "baseline_accuracy": {"mean": 0.9, "std": 0.1, "values": [0.9] * 5}},
               "test": {"accuracy": 1.0, "baseline_accuracy": 1.0},
               "train": {"auc": 1.0, "accuracy": 1.0}}
    text = verdict("tabular_classification", metrics)
    assert "訓練集" not in text and text.endswith("5 折平均）") and not text.startswith("優秀")
