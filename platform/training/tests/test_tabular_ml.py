"""結構式進階：更多演算法、SHAP（圖表與推論時每位病人的主要因素）、學習曲線。"""
import json
import pickle
import subprocess
import sys

import pytest

from conftest import SPLIT, run_template

FEATURES = ["age", "bmi", "glucose", "sex", "smoker"]
STEPS = [{"id": "impute_mean", "columns": ["glucose"]}, {"id": "scale_standard", "columns": ["age", "bmi"]}]
KFOLD = {"method": "kfold", "folds": 3}
CLASSIFIERS = ["logistic_regression", "random_forest", "gradient_boosting", "hist_gradient_boosting", "extra_trees",
               "svm", "knn", "naive_bayes", "mlp"]
REGRESSORS = ["linear_regression", "ridge", "lasso", "random_forest", "gradient_boosting", "hist_gradient_boosting",
              "extra_trees", "svm", "knn", "mlp"]


def config(kind, algorithm, *, target=None, features=FEATURES, hyperparameters=None, validation=None, seed=7,
           missing=None):
    target = target or ("diagnosis" if kind == "tabular_classification" else "sbp")
    out = {"version": 1, "kind": kind, "seed": seed, "split": SPLIT, "hyperparameters": hyperparameters or {},
           "tabular": {"target": target, "features": features, "steps": STEPS, "algorithm": algorithm}}
    if validation:
        out["validation"] = validation
    if missing:
        out["tabular"]["missing"] = missing
    return out


def charts_of(out):
    return json.loads((out / "charts.json").read_text())


EXPECTED_METHOD = {"logistic_regression": "linear", "linear_regression": "linear", "ridge": "linear",
                   "lasso": "linear", "random_forest": "tree", "gradient_boosting": "tree",
                   "hist_gradient_boosting": "tree", "extra_trees": "tree"}


@pytest.mark.parametrize("algorithm", CLASSIFIERS)
def test_every_classifier_trains_with_shap_and_learning_curve(tabular_dataset, tmp_path, algorithm):
    out = tmp_path / "out"
    card = run_template("tabular_classification", config("tabular_classification", algorithm), tabular_dataset, out)
    assert card["algorithm"] == algorithm and 0 <= card["metrics"]["test"]["accuracy"] <= 1
    charts = charts_of(out)
    shap = charts["shap"]
    assert shap["method"] == EXPECTED_METHOD.get(algorithm, "permutation")
    assert [i["feature"] for i in shap["items"]] and {i["feature"] for i in shap["items"]} == set(FEATURES), \
        "SHAP 以原始特徵呈現（sex、smoker 的 One-Hot 欄位加總回原本的欄位）"
    assert shap["rows"] == charts["rows"] and not shap["partial"]
    assert all(len(i["points"]) == shap["rows"] for i in shap["items"])
    assert shap["items"] == sorted(shap["items"], key=lambda i: (-i["mean_abs"], i["feature"]))
    curve = charts["learning_curve"]
    assert curve["method"] == "holdout" and curve["metric"] in ("auc", "accuracy")
    assert [p["size"] for p in curve["points"]] == sorted(p["size"] for p in curve["points"])
    assert curve["reading"] in ("more_data", "overfit", "underfit", "plateau")
    preprocess = pickle.load(open(out / "preprocess.pkl", "rb"))
    assert preprocess["explain"]["method"] == shap["method"]


@pytest.mark.parametrize("algorithm", REGRESSORS)
def test_every_regressor_trains_with_shap_and_learning_curve(tabular_dataset, tmp_path, algorithm):
    out = tmp_path / "out"
    card = run_template("tabular_regression", config("tabular_regression", algorithm), tabular_dataset, out)
    assert set(card["metrics"]["test"]) == {"r2", "mae", "rmse", "baseline_rmse"}
    charts = charts_of(out)
    assert charts["shap"]["method"] == EXPECTED_METHOD.get(algorithm, "permutation")
    assert {i["feature"] for i in charts["shap"]["items"]} == set(FEATURES)
    assert charts["learning_curve"]["metric"] == "r2"


def test_scale_sensitive_models_standardise_inside_the_pickle(tabular_dataset, tmp_path):
    out = tmp_path / "out"
    run_template("tabular_classification", config("tabular_classification", "svm"), tabular_dataset, out)
    model = pickle.load(open(out / "model.pkl", "rb"))
    assert list(model.named_steps) == ["encode", "scale", "model"]
    assert model.named_steps["model"].probability


def test_kfold_learning_curve_uses_the_folds(tabular_dataset, tmp_path):
    out = tmp_path / "out"
    run_template("tabular_classification", config("tabular_classification", "random_forest", validation=KFOLD),
                 tabular_dataset, out)
    curve = charts_of(out)["learning_curve"]
    assert curve["method"] == "kfold" and curve["folds"] == 3


def test_multiclass_shap_explains_the_predicted_class(tabular_dataset, tmp_path):
    out = tmp_path / "out"
    run_template("tabular_classification", config("tabular_classification", "gradient_boosting", target="smoker",
                                                  features=["age", "bmi", "sex"]), tabular_dataset, out)
    shap = charts_of(out)["shap"]
    assert shap["multiclass"] and shap["class"] == "predicted"
    assert shap["method"] == "permutation", "多類別的 GradientBoosting 不能用 TreeExplainer，改用 permutation"


def predictor(out):
    sys.path.insert(0, str(out.parent))
    from trainer.predict import TabularPredictor

    card = json.loads((out / "model_card.json").read_text())
    return TabularPredictor((out / "model.pkl").read_bytes(), (out / "preprocess.pkl").read_bytes(), card, None)


def csv_rows(tabular_dataset, n=5):
    import runtime
    import tabularkit

    frame = tabularkit.load_frame(tabular_dataset, runtime.load_manifest(tabular_dataset))
    return frame.drop(columns=["diagnosis"]).head(n).to_csv(index=False).encode()


@pytest.mark.parametrize("algorithm", ["random_forest", "logistic_regression", "svm"])
def test_inference_returns_top_factors_per_patient(tabular_dataset, tmp_path, algorithm):
    out = tmp_path / "out"
    run_template("tabular_classification", config("tabular_classification", algorithm), tabular_dataset, out)
    answer = predictor(out).predict(csv_rows(tabular_dataset, 8))
    assert len(answer["explanations"]) == 8
    for prediction, factors in zip(answer["predictions"], answer["explanations"]):
        if prediction is None:
            assert factors is None, "無法預測的列沒有解釋"
            continue
        assert 1 <= len(factors) <= 3
        assert all(f["direction"] in ("up", "down") and f["feature"] in FEATURES for f in factors)
        assert [abs(f["impact"]) for f in factors] == sorted((abs(f["impact"]) for f in factors), reverse=True)
    shown = {f["feature"]: f["value"] for factors in answer["explanations"] if factors for f in factors}
    if "age" in shown:
        assert float(shown["age"]) > 10, "顯示標準化前的原始年齡，不是標準化後的值"


def test_inference_without_explain_data_still_predicts(tabular_dataset, tmp_path):
    """舊模型的 preprocess.pkl 沒有 explain：照常預測，沒有 explanations。"""
    out = tmp_path / "out"
    run_template("tabular_classification", config("tabular_classification", "random_forest"), tabular_dataset, out)
    preprocess = pickle.load(open(out / "preprocess.pkl", "rb"))
    del preprocess["explain"]
    (out / "preprocess.pkl").write_bytes(pickle.dumps(preprocess, protocol=4))
    answer = predictor(out).predict(csv_rows(tabular_dataset))
    assert "explanations" not in answer and len(answer["predictions"]) == 5


def test_regression_inference_explains_rows(tabular_dataset, tmp_path):
    out = tmp_path / "out"
    run_template("tabular_regression", config("tabular_regression", "hist_gradient_boosting", missing="impute"),
                 tabular_dataset, out)
    answer = predictor(out).predict(csv_rows(tabular_dataset, 10))
    assert all(f is not None and len(f) >= 1 for f in answer["explanations"]), "補值的模型每一列都有預測與解釋"


@pytest.mark.parametrize("kind,algorithm", [("tabular_classification", "svm"), ("tabular_classification", "mlp"),
                                            ("tabular_regression", "svm"), ("tabular_regression", "lasso")])
def test_tc_b05_06_new_algorithms_load_with_scikit_learn_only(tabular_dataset, tmp_path, kind, algorithm):
    out = tmp_path / "out"
    run_template(kind, config(kind, algorithm, features=["age", "bmi", "sex"]), tabular_dataset, out)
    script = (
        "import pickle, sys, pandas as pd\n"
        "model = pickle.load(open(sys.argv[1], 'rb'))\n"
        "rows = pd.DataFrame({'age': [50.0, 60.0], 'bmi': [22.0, 30.0], 'sex': ['F', 'M']})\n"
        "print(list(model.predict(rows)))\n"
        "assert not any(m.split('.')[0] in ('tabular', 'trainer', 'runtime', 'tabularkit', 'tabularml', 'shap')"
        " for m in sys.modules)\n")
    result = subprocess.run([sys.executable, "-c", script, str(out / "model.pkl")], capture_output=True, text=True,
                            cwd=tmp_path)
    assert result.returncode == 0, result.stderr[-2000:]
