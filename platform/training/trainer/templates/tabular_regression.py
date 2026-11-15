"""結構式迴歸範本（scikit-learn → model.pkl）。

設定（config.json）：
  tabular.target／features／steps   目標（數值）、特徵、前處理步驟（在訓練資料上擬合）
  tabular.algorithm                 linear_regression｜ridge｜lasso｜random_forest｜gradient_boosting｜
                                    hist_gradient_boosting｜extra_trees｜svm｜knn｜mlp
  hyperparameters                   傳給演算法的參數
  split、seed                       訓練／驗證／測試比例與亂數種子
  validation                        {"method": "holdout"}（預設）或 {"method": "kfold", "folds": 5}

產出：model.pkl、preprocess.pkl（含解釋預測用的參考資料）、metrics.json（K 折時含 cv 的平均與標準差）、
charts.json（預測值對實際值、殘差分布、特徵重要性、SHAP、學習曲線）、
splits.json、model_card.json。
"""
from pathlib import Path

import pandas as pd
from sklearn.compose import TransformedTargetRegressor
from sklearn.ensemble import (ExtraTreesRegressor, GradientBoostingRegressor, HistGradientBoostingRegressor,
                              RandomForestRegressor)
from sklearn.linear_model import Lasso, LinearRegression, Ridge
from sklearn.neighbors import KNeighborsRegressor
from sklearn.neural_network import MLPRegressor
from sklearn.preprocessing import StandardScaler
from sklearn.svm import SVR

import runtime
import tabularkit
import tabularml


def scaled_target(regressor):
    """SVM 與神經網路對目標值的大小敏感：訓練時把目標值標準化，預測時自動換回原本的單位。"""
    return TransformedTargetRegressor(regressor=regressor, transformer=StandardScaler())


ALGORITHMS = {
    "linear_regression": lambda seed, hp: LinearRegression(**hp),
    "random_forest": lambda seed, hp: RandomForestRegressor(**{"n_estimators": 50, **hp}, random_state=seed, n_jobs=1),
    "gradient_boosting": lambda seed, hp: GradientBoostingRegressor(**{"n_estimators": 50, **hp}, random_state=seed),
    "ridge": lambda seed, hp: Ridge(**{"alpha": 1.0, **hp}),
    "lasso": lambda seed, hp: Lasso(**{"alpha": 0.1, "max_iter": 10000, **hp}, random_state=seed),
    "hist_gradient_boosting": lambda seed, hp: HistGradientBoostingRegressor(
        **tabularkit.hist_gradient_boosting_params(hp), random_state=seed),
    "extra_trees": lambda seed, hp: ExtraTreesRegressor(**{"n_estimators": 100, **hp}, random_state=seed, n_jobs=1),
    "svm": lambda seed, hp: scaled_target(SVR(**{"C": 1.0, "epsilon": 0.1, **hp})),
    "knn": lambda seed, hp: KNeighborsRegressor(**tabularkit.knn_params(hp), n_jobs=1),
    "mlp": lambda seed, hp: scaled_target(MLPRegressor(**tabularkit.mlp_params(hp), random_state=seed)),
}
# 受數值大小影響的演算法：在 model.pkl 內先標準化特徵（線性迴歸不受影響，維持原樣）
SCALED = {"ridge", "lasso", "svm", "knn", "mlp"}


def train(config: dict, data_dir: Path, out_dir: Path) -> dict:
    prepared = tabularkit.prepare(config, data_dir)
    x_train, y_train, _ = prepared["data"]["train"]
    if not pd.api.types.is_numeric_dtype(y_train):
        raise ValueError(f"目標欄位「{config['tabular']['target']}」不是數值，無法訓練迴歸模型")
    algorithm = config["tabular"]["algorithm"]
    seed, hyper = int(config["seed"]), config.get("hyperparameters") or {}

    def fit(x, y):
        # 補值、文字特徵 One-Hot、標準化都在 Pipeline 內
        model = tabularkit.build_model(ALGORITHMS[algorithm](seed, hyper), x, prepared["missing"],
                                       scale=algorithm in SCALED)
        model.fit(x, y.astype("float64"))
        return model

    metrics = {"rows": {name: len(part[0]) for name, part in prepared["data"].items()},
               "data": tabularkit.data_summary(prepared)}
    if prepared["folds"]:
        metrics["cv"] = tabularkit.cross_validate(
            config, prepared, lambda xt, yt, xv, yv: tabularkit.regression_metrics(
                fit(xt, yt), xv, yv, mean=float(yt.astype("float64").mean())))
    model = fit(x_train, y_train)
    mean = float(y_train.astype("float64").mean())
    for name, (x, y, _) in prepared["data"].items():
        if len(x):
            metrics[name] = tabularkit.regression_metrics(model, x, y, mean=mean)
    explain = tabularml.explain_state(model, x_train, seed)       # 推論時說明每位病人的主要因素（存在 preprocess.pkl）
    charts = tabularkit.charts(config, prepared, model)
    charts["shap"] = tabularml.shap_chart(config, prepared, model, explain)
    charts["learning_curve"] = tabularml.learning_curve(config, prepared, model)
    return tabularkit.save(out_dir, config=config, prepared=prepared, model=model, metrics=metrics, card={},
                           charts=charts, explain=explain)


if __name__ == "__main__":
    raise SystemExit(runtime.main(train))
