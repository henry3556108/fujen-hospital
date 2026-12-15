"""結構式訓練：smoke G2／G4B 的修正（稀有類別 One-Hot、依欄位切分、整數 Target、最小輸入欄位、逐筆預測、影響因素併回原始欄）。"""
import io
import json
import pickle

import numpy as np
import pandas as pd
import pytest

from conftest import DatasetBuilder, run_template


def _rows(n: int = 40) -> pd.DataFrame:
    rng = np.random.RandomState(0)
    stage = ["A"] * 18 + ["B"] * 18 + ["C"] * 2 + ["D"] * 1 + ["A"]     # C、D 只有 1～2 人
    frame = pd.DataFrame({
        "病歷號": [f"P{i:03d}" for i in range(n)],
        "age": rng.randint(40, 85, n),
        "stage": stage[:n],
        "nodules": ["multi", "uni"] * (n // 2),
        "os": rng.uniform(5, 200, n).round(2),           # 結果欄：模型不用，表單不該列出
        "dead": rng.randint(0, 2, n),
        "split": ["train"] * (n - 6) + ["test"] * 6,
    })
    frame["outcome"] = ((frame["age"] > 62) ^ (frame["nodules"] == "uni")).astype(int)
    return frame


def _schema(data: bytes) -> dict:
    """欄位規格：清空允許值（使用者在「欄位確認」清空後，少見的類別才會進資料）。"""
    from tabular.infer import infer_schema

    schema = infer_schema(io.BytesIO(data))
    schema = schema.get("schema", schema)
    for column in schema["columns"]:
        column["allowed"] = None
    return schema


@pytest.fixture
def rare_dataset(tmp_path):
    data = _rows().to_csv(index=False).encode()
    schema = _schema(data)
    b = DatasetBuilder(tmp_path / "dataset", "tabular")
    b.add("c", "c", {"csv": b.blob(data, "csv"), "schema": b.blob(json.dumps(schema).encode(), "json")})
    return b.write()


FEATURES = ["age", "stage_A", "stage_B", "stage_C", "stage_D", "nodules_multi", "nodules_uni"]


def config(**validation):
    return {"version": 1, "kind": "tabular_classification", "seed": 3,
            "split": {"train": 0.8, "validation": 0.0, "test": 0.2},
            "validation": {"method": "kfold", "folds": 5, **validation}, "hyperparameters": {},
            "tabular": {"target": "outcome", "features": FEATURES, "algorithm": "logistic_regression",
                        "missing": "impute",
                        # 「平均數補值：所有適用欄位」會把整數 Target 也轉成小數（G2-10）
                        "steps": [{"id": "onehot", "columns": ["stage", "nodules"]}, {"id": "impute_mean", "columns": []}],
                        "labels": {"target": "結果", "classes": {"1": "發生"}, "columns": {"nodules": "腫瘤數目"}}}}


def test_rare_categories_and_column_split_train(rare_dataset, tmp_path):
    """G2-03／G4B-02：只出現 1～2 次的類別在切分後不見，訓練仍成功；G4B-11：依 split 欄切分。"""
    card = run_template("tabular_classification", config(split_by="column", split_column="split"), rare_dataset,
                        tmp_path / "out")
    splits = json.loads((tmp_path / "out" / "splits.json").read_text())
    assert splits["test"] == list(range(34, 40)) and splits["split_by"] == "column"
    assert splits["split_column"] == "split"
    assert card["classes"] == ["0", "1"], "整數 Target 的類別是「0／1」，不是「0.0／1.0」"
    assert [i["name"] for i in card["inputs"]] == ["age", "stage", "nodules"], "表單只列模型用到的原始欄位"
    assert card["onehot"]["stage_D"] == ["stage", "D"] and card["labels"]["classes"] == {"1": "發生"}
    charts = json.loads((tmp_path / "out" / "charts.json").read_text())
    table = charts["predictions"]
    assert table["subset"] == "test" and table["id_column"] == "病歷號" and table["positive"] == "1"
    assert [r["id"] for r in table["rows"]] == [f"P{i:03d}" for i in range(34, 40)]
    assert all(r["actual"] in ("0", "1") and 0 <= r["probability"] <= 1 for r in table["rows"])


def test_inference_with_raw_columns_only(rare_dataset, tmp_path):
    """推論只送原始欄位（含訓練列沒出現過的類別也能預測）；不需要 os、dead 這類結果欄。"""
    import tabularkit

    run_template("tabular_classification", config(split_by="column", split_column="split"), rare_dataset,
                 tmp_path / "out")
    model = pickle.loads((tmp_path / "out" / "model.pkl").read_bytes())
    preprocess = pickle.loads((tmp_path / "out" / "preprocess.pkl").read_bytes())
    assert tabularkit.needed_columns(preprocess) == ["age", "stage", "nodules"]
    frame = pd.DataFrame({"age": [70, 50], "stage": ["D", "C"], "nodules": ["uni", "multi"]})
    predictions, notes, probabilities = tabularkit.predict_frame(model, preprocess, frame, with_probability=True)
    assert set(predictions) <= {"0", "1"} and None not in predictions
    assert all(p is not None for p in probabilities)


def test_unknown_split_value_is_explained(rare_dataset, tmp_path):
    import tabularkit
    from tabular.errors import TabularError

    frame = _rows()
    frame.loc[3, "split"] = "holdout"
    with pytest.raises(TabularError, match="無法辨識的值：holdout"):
        tabularkit.column_split(frame, "split")
    assert tabularkit.column_split(_rows(), "split")["test"] == list(range(34, 40))


def test_missing_target_rows_are_left_out_before_imputing(tmp_path):
    """G2-09：Target 有缺值的病人不使用（不會被「平均數補值」補成 0.48 這種新類別）。"""
    frame = _rows()
    frame["outcome"] = frame["outcome"].astype("float64")
    frame.loc[5, "outcome"] = np.nan
    data = frame.to_csv(index=False).encode()
    schema = _schema(data)
    b = DatasetBuilder(tmp_path / "dataset", "tabular")
    b.add("c", "c", {"csv": b.blob(data, "csv"), "schema": b.blob(json.dumps(schema).encode(), "json")})
    card = run_template("tabular_classification", config(split_by="column", split_column="split"), b.write(),
                        tmp_path / "out")
    assert card["classes"] == ["0", "1"]
    assert card["metrics"]["data"]["left_out"]["train"]["missing_target"] == 1


def test_onehot_factors_are_merged_back_to_the_source_column():
    """G4B-05：同一個原始欄位的 One-Hot 欄 SHAP 相加，顯示「欄位＝原始值」。"""
    import tabularml

    class Fake:
        columns = ["age", "nodules_multi", "nodules_uni"]

        def explain(self, x, seconds=None):
            return np.array([[[0.1], [0.3], [0.2]]])

    x = pd.DataFrame({"age": [70.0], "nodules_multi": [1.0], "nodules_uni": [0.0]})
    raw = pd.DataFrame({"age": [70], "nodules": ["multi"]})
    rows = tabularml.explain_rows(None, {}, x, raw, explainer=Fake(),
                                  onehot={"nodules_multi": ["nodules", "multi"], "nodules_uni": ["nodules", "uni"]})
    assert rows[0][0] == {"feature": "nodules", "value": "multi", "direction": "up", "impact": 0.5, "category": True}
    assert rows[0][1]["feature"] == "age"
