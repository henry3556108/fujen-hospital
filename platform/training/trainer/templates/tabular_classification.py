"""結構式分類範本（scikit-learn → model.pkl）。

設定（config.json）：
  tabular.target／features／steps   目標、特徵、前處理步驟（在訓練資料上擬合）
  tabular.algorithm                 logistic_regression｜random_forest｜gradient_boosting｜hist_gradient_boosting｜
                                    extra_trees｜svm｜knn｜naive_bayes｜mlp
  hyperparameters                   傳給演算法的參數（例如 {"C": 1.0} 或 {"n_estimators": 50}）
  split、seed                       訓練／驗證／測試比例與亂數種子
  validation                        {"method": "holdout"}（預設）或 {"method": "kfold", "folds": 5}

產出：model.pkl、preprocess.pkl（含解釋預測用的參考資料）、metrics.json（K 折時含 cv 的平均與標準差）、
charts.json（混淆矩陣、ROC 曲線〔二元分類〕、特徵重要性、SHAP、學習曲線）、
splits.json、model_card.json。
"""
from pathlib import Path

from sklearn.ensemble import (ExtraTreesClassifier, GradientBoostingClassifier, HistGradientBoostingClassifier,
                              RandomForestClassifier)
from sklearn.linear_model import LogisticRegression
from sklearn.naive_bayes import GaussianNB
from sklearn.neighbors import KNeighborsClassifier
from sklearn.neural_network import MLPClassifier
from sklearn.svm import SVC

import runtime
import tabularkit
import tabularml

ALGORITHMS = {
    "logistic_regression": lambda seed, hp: LogisticRegression(**{"max_iter": 1000, **hp}, random_state=seed),
    "random_forest": lambda seed, hp: RandomForestClassifier(**{"n_estimators": 50, **hp}, random_state=seed, n_jobs=1),
    "gradient_boosting": lambda seed, hp: GradientBoostingClassifier(**{"n_estimators": 50, **hp}, random_state=seed),
    "hist_gradient_boosting": lambda seed, hp: HistGradientBoostingClassifier(
        **tabularkit.hist_gradient_boosting_params(hp), random_state=seed),
    "extra_trees": lambda seed, hp: ExtraTreesClassifier(**{"n_estimators": 100, **hp}, random_state=seed, n_jobs=1),
    "svm": lambda seed, hp: SVC(**{"C": 1.0, **hp}, probability=True, random_state=seed),
    "knn": lambda seed, hp: KNeighborsClassifier(**tabularkit.knn_params(hp), n_jobs=1),
    "naive_bayes": lambda seed, hp: GaussianNB(**hp),
    "mlp": lambda seed, hp: MLPClassifier(**tabularkit.mlp_params(hp), random_state=seed),
}
# 受數值大小影響的演算法：在 model.pkl 內先標準化（邏輯斯迴歸維持原樣，與先前的模型檔相同）
SCALED = {"svm", "knn", "mlp"}


def fit(make, x, y, *, where="訓練資料", missing="drop", scale=False):
    y = y.astype(str)
    if y.nunique() < 2:
        raise ValueError(f"{where}的目標欄位只有一種類別，無法訓練分類模型")
    model = tabularkit.build_model(make(), x, missing, scale=scale)   # 補值、文字特徵 One-Hot、標準化都在 Pipeline 內
    model.fit(x, y)
    return model


def train(config: dict, data_dir: Path, out_dir: Path) -> dict:
    prepared = tabularkit.prepare(config, data_dir)
    algorithm = config["tabular"]["algorithm"]
    seed, hyper = int(config["seed"]), config.get("hyperparameters") or {}
    missing = prepared["missing"]

    def make():
        return ALGORITHMS[algorithm](seed, hyper)

    scale = algorithm in SCALED
    metrics = {"rows": {name: len(part[0]) for name, part in prepared["data"].items()},
               "data": tabularkit.data_summary(prepared)}
    if prepared["folds"]:
        metrics["cv"] = tabularkit.cross_validate(
            config, prepared, lambda xt, yt, xv, yv: tabularkit.classification_metrics(
                fit(make, xt, yt, where="交叉驗證某一折的訓練資料", missing=missing, scale=scale), xv, yv,
                majority=tabularkit.majority_label(yt)))
    x_train, y_train, _ = prepared["data"]["train"]
    model = fit(make, x_train, y_train, missing=missing, scale=scale)
    majority = tabularkit.majority_label(y_train)
    classes = [str(c) for c in model.classes_]
    # 比較基準以訓練資料最常見的類別計算（不偷看測試集）；一併記下它在訓練資料占多少，網頁才能說清楚
    metrics["labels"] = {"majority": majority, **({"positive": classes[1]} if len(classes) == 2 else {}),
                         "majority_train": {"count": int((y_train.astype(str) == majority).sum()), "rows": len(y_train)}}
    for name, (x, y, _) in prepared["data"].items():
        if len(x):
            metrics[name] = tabularkit.classification_metrics(model, x, y, majority=majority)
    explain = tabularml.explain_state(model, x_train, seed)       # 推論時說明每位病人的主要因素（存在 preprocess.pkl）
    charts = tabularkit.charts(config, prepared, model)
    charts["shap"] = tabularml.shap_chart(config, prepared, model, explain)
    charts["learning_curve"] = tabularml.learning_curve(config, prepared, model)
    return tabularkit.save(out_dir, config=config, prepared=prepared, model=model, metrics=metrics,
                           card={"classes": classes},
                           charts=charts, explain=explain)


if __name__ == "__main__":
    raise SystemExit(runtime.main(train))
