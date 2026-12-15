"""結構式訓練的進階分析：SHAP（每個特徵把預測推高或拉低多少）與學習曲線。

與 tabularkit.py 一起跟著「匯出原始碼」帶走。shap（MIT）只在用到時才 import：沒有安裝時略過 SHAP 圖表，其餘照常。
model.pkl 仍然只有 scikit-learn 物件；SHAP 需要的參考資料（以訓練資料分群後的代表值，不是個別病人）放在
preprocess.pkl 的 "explain"，推論時用來說明「這位病人的哪些特徵把預測推高或拉低」。

SHAP 的算法依演算法而定：
  tree         決策樹類（隨機森林、極端隨機樹、梯度提升、直方圖梯度提升）用 shap.TreeExplainer（不需要參考資料）
  linear       線性類（邏輯斯迴歸、線性、Ridge、Lasso）用 shap.LinearExplainer（以訓練資料的平均值為參考）
  permutation  其他（SVM、KNN、單純貝氏、神經網路）用 shap.PermutationExplainer：
               把特徵換成參考資料的值看預測變多少；限制列數與秒數，超過時只算前面的列
SHAP 一律以「原始特徵」呈現：文字特徵 One-Hot 後的多個欄位加總回原本的欄位。
"""
from __future__ import annotations

import time
import warnings
from typing import Any

import numpy as np
import pandas as pd

import tabularkit

# ---------------------------------------------------------------- 共用

MAX_SHAP_ROWS = 200          # 圖表最多解釋幾位病人（測試集多於此數時等距取樣）
MAX_SHAP_FEATURES = 15       # 蜂群圖最多畫幾個特徵
SHAP_SECONDS = 120.0         # 訓練時 permutation 方法最多花幾秒
MAX_BACKGROUND = 10          # 參考資料最多幾群
BACKGROUND_GROUP = 10        # 每群至少約幾位病人（不存個別病人的資料）
TOP_FACTORS = 3              # 推論時每位病人列出幾個主要因素


def _final(model: Any) -> tuple[Any, Any]:
    """(前段轉換〔補值、One-Hot、標準化〕或 None, 最後的估計器)。"""
    steps = getattr(model, "steps", None)
    if not steps:
        return None, model
    return (model[:-1] if len(steps) > 1 else None), steps[-1][1]


def _source_columns(model: Any, columns: list[str], width: int) -> list[str] | None:
    """前段轉換輸出的每一欄來自哪個原始特徵（One-Hot 的多欄對回同一個特徵）；對不起來時回 None。"""
    from sklearn.compose import ColumnTransformer
    from sklearn.preprocessing import OneHotEncoder

    prefix, _ = _final(model)
    if prefix is None:
        out = list(columns)
    else:
        ct = next((s for _, s in prefix.steps if isinstance(s, ColumnTransformer)), None)
        if ct is None:
            out = list(columns)
        else:
            out = []
            for _, part, cols in ct.transformers_:
                if isinstance(part, str) and part == "drop":
                    continue
                names = [columns[c] if isinstance(c, (int, np.integer)) else c for c in cols]
                encoder = part if isinstance(part, OneHotEncoder) else \
                    getattr(part, "named_steps", {}).get("onehot") if not isinstance(part, str) else None
                if encoder is None:
                    out += names
                else:
                    for name, categories in zip(names, encoder.categories_):
                        out += [name] * len(categories)
    return out if len(out) == width else None


def _classes(model: Any) -> list[str] | None:
    classes = getattr(model, "classes_", None)
    return None if classes is None else [str(c) for c in classes]


def _numbers(x: pd.DataFrame) -> list[str]:
    cats = set(tabularkit.categorical_columns(x))
    return [c for c in x.columns if c not in cats]


# ---------------------------------------------------------------- SHAP 的參考資料（存進 preprocess.pkl）

def explain_state(model: Any, x: pd.DataFrame, seed: int) -> dict:
    """推論時解釋預測需要的資料：方法與參考資料。參考資料是訓練資料分群（KMeans）後每群的中位數
    （文字特徵取最常見的值），每群至少約 BACKGROUND_GROUP 位病人，不含個別病人的資料。"""
    columns = [str(c) for c in x.columns]
    numbers = set(_numbers(x))
    k = max(1, min(MAX_BACKGROUND, len(x) // BACKGROUND_GROUP))
    labels = np.zeros(len(x), dtype=int)
    if k > 1:
        from sklearn.cluster import KMeans
        from sklearn.preprocessing import StandardScaler

        prefix, _ = _final(model)
        z = prefix.transform(x) if prefix is not None else x.to_numpy(dtype="float64")
        z = np.nan_to_num(StandardScaler().fit_transform(np.asarray(z, dtype="float64")))
        labels = KMeans(n_clusters=k, n_init=4, random_state=seed).fit_predict(z)
    rows = []
    for group in sorted(set(labels.tolist())):
        part = x[labels == group]
        row = []
        for c in columns:
            values = part[c].dropna()
            if not len(values):
                row.append(None)
            elif c in numbers:
                row.append(float(values.median()))
            else:
                counts = values.astype(str).value_counts()
                row.append(str(sorted(counts[counts == counts.max()].index)[0]))
        rows.append(row)
    _, final = _final(model)
    state: dict[str, Any] = {"version": 1, "method": method_of(final),
                             "background": {"columns": columns, "numbers": [c for c in columns if c in numbers],
                                            "rows": rows}}
    if state["method"] == "linear":
        prefix, _ = _final(model)
        z = prefix.transform(x) if prefix is not None else x.to_numpy(dtype="float64")
        state["mean"] = [float(v) for v in np.nanmean(np.asarray(z, dtype="float64"), axis=0)]
    return state


def method_of(final: Any) -> str:
    from sklearn.ensemble import (ExtraTreesClassifier, ExtraTreesRegressor, GradientBoostingClassifier,
                                  GradientBoostingRegressor, HistGradientBoostingClassifier,
                                  HistGradientBoostingRegressor, RandomForestClassifier, RandomForestRegressor)
    from sklearn.linear_model import ElasticNet, Lasso, LinearRegression, LogisticRegression, Ridge
    from sklearn.tree import DecisionTreeClassifier, DecisionTreeRegressor

    trees = (RandomForestClassifier, RandomForestRegressor, ExtraTreesClassifier, ExtraTreesRegressor,
             GradientBoostingClassifier, GradientBoostingRegressor, HistGradientBoostingClassifier,
             HistGradientBoostingRegressor, DecisionTreeClassifier, DecisionTreeRegressor)
    if isinstance(final, trees):
        # shap 的 TreeExplainer 只支援二元分類的 GradientBoostingClassifier
        if isinstance(final, GradientBoostingClassifier) and len(final.classes_) > 2:
            return "permutation"
        return "tree"
    if isinstance(final, (LogisticRegression, LinearRegression, Ridge, Lasso, ElasticNet)):
        return "linear"
    return "permutation"


# ---------------------------------------------------------------- SHAP 計算

class _Coder:
    """permutation 方法在「原始特徵」上換值：文字特徵先編成整數代碼（shap 的 masker 只吃數字），
    呼叫模型前再換回文字。"""

    def __init__(self, columns: list[str], numbers: list[str], frames: list[pd.DataFrame]):
        self.columns, self.numbers = columns, set(numbers)
        self.categories: dict[str, list[str]] = {}
        for c in columns:
            if c not in self.numbers:
                seen = set()
                for frame in frames:
                    seen |= {str(v) for v in frame[c].dropna()}
                self.categories[c] = sorted(seen)

    def encode(self, frame: pd.DataFrame) -> np.ndarray:
        out = np.full((len(frame), len(self.columns)), np.nan)
        for j, c in enumerate(self.columns):
            if c in self.numbers:
                out[:, j] = pd.to_numeric(frame[c], errors="coerce").to_numpy(dtype="float64")
            else:
                index = {v: i for i, v in enumerate(self.categories[c])}
                out[:, j] = [np.nan if pd.isna(v) else index[str(v)] for v in frame[c]]
        return out

    def decode(self, z: np.ndarray) -> pd.DataFrame:
        data = {}
        for j, c in enumerate(self.columns):
            if c in self.numbers:
                data[c] = z[:, j].astype("float64")
            else:
                names = self.categories[c]
                data[c] = pd.Series([np.nan if np.isnan(v) else names[int(v)] for v in z[:, j]], dtype=object)
        return pd.DataFrame(data)


def background_frame(state: dict) -> pd.DataFrame:
    bg = state["background"]
    numbers = set(bg["numbers"])
    data = {}
    for j, c in enumerate(bg["columns"]):
        values = [row[j] for row in bg["rows"]]
        data[c] = pd.Series([np.nan if v is None else float(v) for v in values], dtype="float64") if c in numbers \
            else pd.Series([np.nan if v is None else str(v) for v in values], dtype=object)
    return pd.DataFrame(data)


class Explainer:
    """以 state（explain_state 的結果）解釋 model 對 x 的預測。explain() 回傳 (n, 特徵數, 輸出數) 的 SHAP 值：
    迴歸與二元分類只有 1 個輸出（二元分類是「陽性」那一類），多類別是每一類一個輸出。"""

    def __init__(self, model: Any, state: dict, *, seed: int = 0):
        import shap  # noqa: F401  沒有安裝時由呼叫端處理 ImportError

        self.model, self.state, self.seed = model, state, seed
        self.columns = list(state["background"]["columns"])
        self.classes = _classes(model)
        self.method = state.get("method") or "permutation"
        self._shap = None
        self.output = self._output()

    def _output(self) -> str:
        """SHAP 值的單位：value 預測值（迴歸）、probability 機率、log_odds 對數勝算（梯度提升與邏輯斯迴歸的內部分數）。"""
        from sklearn.ensemble import GradientBoostingClassifier, HistGradientBoostingClassifier
        from sklearn.linear_model import LogisticRegression

        if self.classes is None:
            return "value"
        _, final = _final(self.model)
        if self.method == "tree" and isinstance(final, (GradientBoostingClassifier, HistGradientBoostingClassifier)):
            return "log_odds"
        if self.method == "linear" and isinstance(final, LogisticRegression):
            return "log_odds"
        return "probability"

    def _outputs(self, values: np.ndarray) -> np.ndarray:
        values = np.asarray(values, dtype="float64")
        if values.ndim == 2:
            values = values[:, :, None]
        if self.classes is not None and len(self.classes) == 2 and values.shape[2] == 2:
            values = values[:, :, 1:]          # 二元分類只看陽性（第二類）
        return values

    def _encoded(self, x: pd.DataFrame) -> np.ndarray:
        values = np.asarray(self._prefix.transform(x) if self._prefix is not None else x.to_numpy(dtype="float64"),
                            dtype="float64")
        if self._sources is None:
            raise ValueError("前處理後的欄位對不回原始特徵")
        return values

    def _setup(self, x: pd.DataFrame) -> None:
        import shap

        self._prefix, final = _final(self.model)
        if self.method in ("tree", "linear"):
            width = np.asarray(self._prefix.transform(x.iloc[:1]) if self._prefix is not None else x.iloc[:1]).shape[1]
            self._sources = _source_columns(self.model, self.columns, width)
            if self._sources is None:
                self.method = "permutation"
                self.output = self._output()
        if self.method == "tree":
            self._shap = shap.TreeExplainer(final)
        elif self.method == "linear":
            mean = np.asarray(self.state["mean"], dtype="float64").reshape(1, -1)
            self._shap = shap.LinearExplainer(final, shap.maskers.Independent(mean, max_samples=1))

    def _aggregate(self, values: np.ndarray) -> np.ndarray:
        out = np.zeros((values.shape[0], len(self.columns), values.shape[2]))
        position = {c: j for j, c in enumerate(self.columns)}
        for k, source in enumerate(self._sources):
            out[:, position[source], :] += values[:, k, :]
        return out

    def _permutation(self, x: pd.DataFrame, deadline: float | None, chunk: int) -> tuple[np.ndarray, int]:
        import shap

        background = background_frame(self.state)
        coder = _Coder(self.columns, self.state["background"]["numbers"], [background, x])
        model, classes = self.model, self.classes

        def predict(z: np.ndarray) -> np.ndarray:
            frame = coder.decode(z)
            if classes is None:
                return np.asarray(model.predict(frame), dtype="float64")
            proba = model.predict_proba(frame)
            return proba[:, 1] if len(classes) == 2 else proba

        explainer = shap.PermutationExplainer(predict, shap.maskers.Independent(coder.encode(background),
                                                                                max_samples=len(background)),
                                              seed=self.seed)
        z = coder.encode(x)
        evals = 3 * (2 * len(self.columns) + 1)
        parts, done = [], 0
        while done < len(z):
            if deadline is not None and done and time.monotonic() > deadline:
                break
            part = explainer(z[done:done + chunk], max_evals=evals, silent=True).values
            parts.append(self._outputs(part))
            done += len(part)
        return np.concatenate(parts) if parts else np.zeros((0, len(self.columns), 1)), done

    def explain(self, x: pd.DataFrame, *, seconds: float | None = None, chunk: int = 25) -> np.ndarray:
        """回傳 SHAP 值；有時限時可能只算前面幾列（回傳的列數較少）。"""
        x = x[self.columns]
        if self._shap is None and self.method != "permutation":
            self._setup(x)
        if self.method == "permutation":
            deadline = None if seconds is None else time.monotonic() + seconds
            values, _ = self._permutation(x, deadline, chunk)
            return values
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            if self.method == "tree":
                raw = self._shap.shap_values(self._encoded(x), check_additivity=False)
            else:
                raw = self._shap.shap_values(self._encoded(x))
        if isinstance(raw, list):              # 舊版 shap：每一類一個陣列
            raw = np.stack(raw, axis=-1)
        return self._aggregate(self._outputs(raw))


def _pick_class(values: np.ndarray, model: Any, x: pd.DataFrame) -> np.ndarray:
    """(n, 特徵, 輸出) → (n, 特徵)：只有一個輸出時直接用；多類別取每一列預測的那一類。"""
    if values.shape[2] == 1:
        return values[:, :, 0]
    classes = _classes(model)
    predicted = [str(p) for p in model.predict(x.iloc[:len(values)])]
    index = [classes.index(p) for p in predicted]
    return values[np.arange(len(values)), :, index]


def shap_chart(config: dict, prepared: dict, model: Any, state: dict | None) -> dict | None:
    """charts.json 的 shap：各特徵平均影響（|SHAP| 的平均）排序，與蜂群圖的點（每位病人一點：SHAP 值、特徵值高低）。"""
    if state is None:
        return None
    subset = tabularkit.chart_subset(prepared)
    x, _, _ = prepared["data"][subset]
    if not len(x):
        return None
    keep = tabularkit._evenly(len(x), MAX_SHAP_ROWS)
    x = x.iloc[keep].reset_index(drop=True)
    try:
        explainer = Explainer(model, state, seed=int(config["seed"]))
    except ImportError:
        print("沒有安裝 shap，略過 SHAP 圖表（pip install shap）")
        return None
    started = time.monotonic()
    try:
        values3 = explainer.explain(x, seconds=SHAP_SECONDS)
    except Exception as exc:  # noqa: BLE001  SHAP 失敗不影響模型與其他圖表
        print(f"SHAP 計算失敗，略過：{type(exc).__name__}: {exc}")
        return None
    n = len(values3)
    values = _pick_class(values3, model, x)
    multi = values3.shape[2] > 1
    mean_abs = np.abs(values3).mean(axis=(0, 2)) if n else np.zeros(len(explainer.columns))
    order = sorted(range(len(explainer.columns)), key=lambda j: (-mean_abs[j], explainer.columns[j]))
    numbers = set(_numbers(x))
    items = []
    for rank, j in enumerate(order):
        column = explainer.columns[j]
        item = {"feature": column, "mean_abs": tabularkit._r(mean_abs[j]) or 0.0}
        if rank < MAX_SHAP_FEATURES and n:
            raw = x[column].iloc[:n]
            color: list[float | None] = [None] * n
            if column in numbers:
                v = pd.to_numeric(raw, errors="coerce").to_numpy(dtype="float64")
                finite = v[np.isfinite(v)]
                if len(finite):
                    lo, hi = float(finite.min()), float(finite.max())
                    color = [None if not np.isfinite(a) else (0.5 if hi == lo else round((a - lo) / (hi - lo), 3))
                             for a in v]
            item["points"] = [[tabularkit._r(values[i, j]), color[i]] for i in range(n)]
        items.append(item)
    classes = _classes(model)
    return {"method": explainer.method, "output": explainer.output, "subset": subset, "rows": n,
            "requested": len(x), "partial": n < len(x), "seconds": round(time.monotonic() - started, 1),
            "class": None if classes is None else (classes[1] if len(classes) == 2 else "predicted"),
            "multiclass": multi, "items": items}


def _display(value: Any) -> str | None:
    if value is None or (not isinstance(value, str) and pd.isna(value)):
        return None
    if isinstance(value, (bool, np.bool_)):
        return "true" if value else "false"
    if isinstance(value, (int, float, np.integer, np.floating)):
        return f"{float(value):.4g}"
    return str(value)


def explain_rows(model: Any, state: dict, x: pd.DataFrame, raw: pd.DataFrame | None = None, *,
                 seconds: float | None = None, explainer: Explainer | None = None,
                 onehot: dict | None = None) -> list[list[dict] | None]:
    """每位病人的主要因素（推論用）：|SHAP| 最大的 TOP_FACTORS 個特徵，各自把預測推高（up）或拉低（down）。
    二元分類是「陽性」的機率，多類別是預測的那一類，迴歸是預測值。特徵值優先顯示前處理前的原始值
    （例如標準化前的年齡），原始資料沒有這個欄位才顯示模型看到的值。
    onehot（tabularkit.onehot_sources）：前處理 One-Hot 產生的多個欄位（tumor_nodul_multinodular、
    tumor_nodul_uninodular…）SHAP 相加併回原本的欄位（tumor_nodul），值顯示這位病人的原始值（multinodular），
    並標 category＝True，說明時寫成「tumor_nodul＝multinodular」。有時限時，來不及算的列為 None。"""
    explainer = explainer or Explainer(model, state)
    values = _pick_class(explainer.explain(x, seconds=seconds), model, x)
    onehot = onehot or {}
    # 欄位分組：One-Hot 欄併回原始欄（原始資料裡要有這一欄才併，否則照舊逐欄說明）
    groups: dict[str, list[int]] = {}
    for j, column in enumerate(explainer.columns):
        source = onehot.get(column)
        key = source[0] if source and raw is not None and source[0] in raw.columns else column
        groups.setdefault(key, []).append(j)
    names = list(groups)
    out: list[list[dict] | None] = [None] * len(x)
    for i in range(len(values)):
        summed = np.array([float(np.sum(values[i, groups[name]])) for name in names])
        order = np.argsort(-np.abs(summed), kind="stable")[:TOP_FACTORS]
        factors = []
        for k in order:
            if abs(summed[k]) < 1e-9:
                continue
            name = names[k]
            merged = len(groups[name]) > 1 or explainer.columns[groups[name][0]] != name
            column = name if merged else explainer.columns[groups[name][0]]
            shown = raw[column].iloc[i] if raw is not None and column in raw.columns else x[column].iloc[i]
            factor = {"feature": column, "value": _display(shown),
                      "direction": "up" if summed[k] > 0 else "down", "impact": round(float(summed[k]), 6)}
            if merged:
                factor["category"] = True
            if factor["value"] is None:     # 原始資料缺值：模型用的是補上的值（前處理或模型內的補值）
                factor["missing"] = True
                if not merged:
                    factor["value"] = _display(x[column].iloc[i])
            factors.append(factor)
        out[i] = factors
    return out


# ---------------------------------------------------------------- 評分（學習曲線用）

def score_metric(kind: str, ys: list[pd.Series]) -> str:
    """學習曲線用的分數：二元分類且每份驗證資料都有兩類時用 AUC，其他分類用準確率，迴歸用 R²。"""
    if kind != "tabular_classification":
        return "r2"
    if all(y.astype(str).nunique() == 2 for y in ys) and len({v for y in ys for v in y.astype(str)}) == 2:
        return "auc"
    return "accuracy"


def score(metric: str, model: Any, x: pd.DataFrame, y: pd.Series) -> float:
    if metric == "auc":
        value = tabularkit.binary_auc(model, x, y.astype(str))
        return float("nan") if value is None else value
    if metric == "accuracy":
        return float((pd.Series(model.predict(x)).astype(str).to_numpy() == y.astype(str).to_numpy()).mean())
    from sklearn.metrics import r2_score

    return float(r2_score(y.astype("float64"), model.predict(x))) if len(x) > 1 else float("nan")


def _splitter(kind: str, y: pd.Series, folds: int, seed: int):
    from sklearn.model_selection import KFold, StratifiedKFold

    if kind == "tabular_classification":
        counts = y.astype(str).value_counts()
        if len(counts) >= 2 and counts.min() >= folds:
            return StratifiedKFold(folds, shuffle=True, random_state=seed), True
    return KFold(folds, shuffle=True, random_state=seed), False


# ---------------------------------------------------------------- 學習曲線

LEARNING_SIZES = (0.2, 0.4, 0.6, 0.8, 1.0)


def learning_curve(config: dict, prepared: dict, model: Any) -> dict | None:
    """用不同份量的訓練資料重新訓練（同一個演算法與超參數），看訓練分數與驗證分數怎麼變。
    驗證方式跟設定一致：K 折時用同樣的折數輪流驗證；固定比例切分時用驗證集，沒有驗證集時用訓練資料做 3 折。
    K 折時前處理以全部的訓練資料擬合（與正式模型相同），不是每折重新擬合。"""
    from sklearn.model_selection import learning_curve as sk_learning_curve

    kind, seed = config["kind"], int(config["seed"])
    x, y, _ = prepared["data"]["train"]
    xv, yv, _ = prepared["data"]["validation"]
    validation = tabularkit.validation_of(config)
    if kind == "tabular_classification":
        y, yv = y.astype(str), yv.astype(str)
    else:
        y, yv = y.astype("float64"), yv.astype("float64")
    if validation["method"] == "kfold" or not len(xv):
        folds = validation["folds"] if validation["method"] == "kfold" else 3
        if len(x) < folds * 2:
            return None
        splitter, _ = _splitter(kind, y, folds, seed)
        cv = list(splitter.split(np.zeros(len(x)), y))
        method = "kfold" if validation["method"] == "kfold" else "cv3"
        data_x, data_y = x, y
        held = [y.iloc[v] for _, v in cv]
    else:
        data_x = pd.concat([x, xv], ignore_index=True)
        data_y = pd.concat([y, yv], ignore_index=True)
        cv = [(np.arange(len(x)), np.arange(len(x), len(x) + len(xv)))]
        method = "holdout"
        held = [yv]
    metric = score_metric(kind, held)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        sizes, train, test = sk_learning_curve(
            model, data_x, data_y, train_sizes=list(LEARNING_SIZES), cv=cv, n_jobs=1, shuffle=True,
            random_state=seed, error_score=np.nan, scoring=lambda est, a, b: score(metric, est, a, b))
    points = []
    for size, tr, te in zip(sizes, train, test):
        if np.isfinite(te).any() and np.isfinite(tr).any():
            points.append({"size": int(size), "train": tabularkit._r(np.nanmean(tr)),
                           "train_std": tabularkit._r(np.nanstd(tr)), "validation": tabularkit._r(np.nanmean(te)),
                           "validation_std": tabularkit._r(np.nanstd(te))})
    if len(points) < 2:
        return None
    return {"metric": metric, "method": method, "folds": len(cv), "points": points,
            "reading": reading(metric, points)}


LOW = {"auc": 0.7, "accuracy": 0.6, "r2": 0.5}


def reading(metric: str, points: list[dict]) -> str:
    """學習曲線的白話判讀（網頁與報表依代碼顯示）：
    more_data 驗證分數仍在上升，增加資料可能有幫助；overfit 訓練分數遠高於驗證分數且不再上升（只記住訓練資料）；
    underfit 兩者都偏低（模型太簡單或特徵不足）；plateau 已趨平，再加資料幫助可能不大。"""
    last, before = points[-1], points[-2]
    gap = (last["train"] or 0) - (last["validation"] or 0)
    rising = (last["validation"] or 0) - (before["validation"] or 0) >= 0.01
    if gap >= 0.1:
        return "more_data" if rising else "overfit"
    if (last["validation"] or 0) < LOW.get(metric, 0.5):
        return "underfit"
    return "more_data" if rising else "plateau"
