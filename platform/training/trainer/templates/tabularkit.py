"""結構式訓練範本共用：讀凍結的 CSV、切分（固定比例或 K 折交叉驗證）、在訓練資料上擬合前處理、評估、
寫出 pkl 與結果圖表資料（charts.json：混淆矩陣、ROC、特徵重要性、迴歸散佈與殘差；不進模型檔）。

model.pkl 只含 scikit-learn 原生物件，平台外只要有 scikit-learn 就能載入：

    import pickle, pandas as pd
    model = pickle.load(open("model.pkl", "rb"))
    model.predict(pd.DataFrame(rows, columns=model.feature_names_in_))

輸入必須是「前處理後」的特徵欄位（欄位名稱見 model.feature_names_in_ 或 model_card.json）。
平台上的推論會先套用 preprocess.pkl（在訓練資料上擬合的前處理），所以可以直接上傳原始 CSV。

缺值（設定的 tabular.missing）：
  impute  數字特徵補訓練資料的中位數、文字特徵補最常見的值（scikit-learn SimpleImputer，在 model.pkl 內），
          含缺值的病人照樣訓練與預測。
  drop    不使用特徵含缺值的病人（沒有 missing 的舊設定也是這樣），預測時這些列不預測。
目標欄位有缺值的病人一律不使用。
"""
from __future__ import annotations

import io
import pickle
from pathlib import Path
from typing import Any, Callable

import numpy as np
import pandas as pd
from tabular.errors import TabularError
from tabular.fitted import FittedPipeline, fit_pipeline
from tabular.preprocess import apply_pipeline, split_selection
from tabular.schema import Schema
from tabular.validate import load_clean_csv

import runtime

LIBRARIES = ["scikit-learn", "pandas", "numpy", "shap"]


def load_frame(data_dir: Path, manifest: dict) -> pd.DataFrame:
    files = manifest["items"][0]["files"]
    schema = Schema.from_dict(runtime.load_config(runtime.blob_path(data_dir, files["schema"])))
    return load_clean_csv(io.BytesIO(runtime.blob_path(data_dir, files["csv"]).read_bytes()), schema)


def feature_matrix(frame: pd.DataFrame, features: list[str], onehot: dict | None = None) -> pd.DataFrame:
    """特徵矩陣：數值與是否欄位轉成小數；文字／類別欄位保留文字（缺值仍是缺值），
    由 build_model() 在 scikit-learn Pipeline 內做 One-Hot，使用者不必先自己編碼。
    onehot（onehot_sources() 的結果）：前處理 One-Hot 產生的欄位在這份資料裡沒有出現時（某一類只有 1～2 人，
    切分後不在這一份）補 0，而不是報「找不到特徵欄位」。"""
    if onehot:
        absent = [c for c in features if c not in frame.columns and c in onehot]
        if absent:
            frame = frame.assign(**{c: 0 for c in absent})
    missing = [c for c in features if c not in frame.columns]
    if missing:
        raise TabularError(f"前處理後找不到特徵欄位：{'、'.join(missing)}", code="column_not_found")
    dates = [c for c in features if pd.api.types.is_datetime64_any_dtype(frame[c])]
    if dates:
        raise TabularError(f"特徵欄位「{'、'.join(dates)}」是日期，不能直接當特徵；請先用前處理轉成天數或年齡等數字",
                           code="column_not_numeric")
    out = {}
    for c in features:
        col = frame[c]
        if pd.api.types.is_numeric_dtype(col) or pd.api.types.is_bool_dtype(col):
            out[c] = col.astype("float64")
        else:   # 缺值一律是 np.nan（SimpleImputer 認得），其餘轉成文字
            out[c] = pd.Series([np.nan if pd.isna(v) else str(v) for v in col], index=col.index, dtype=object)
    return pd.DataFrame(out, index=frame.index)


def categorical_columns(x: pd.DataFrame) -> list[str]:
    return [c for c in x.columns if x[c].dtype == object]


def onehot_sources(fitted: Any) -> dict[str, list[str]]:
    """前處理 One-Hot 產生的欄位 → [原始欄位, 類別值]（例如 tumor_nodul_multinodular → [tumor_nodul, multinodular]）。
    從擬合好的編碼器取得，不用底線拆欄名（欄名本身可能有底線）。不是平台的前處理時為空。"""
    out: dict[str, list[str]] = {}
    if not isinstance(fitted, FittedPipeline):
        return out
    for step in fitted.steps:
        if step.id != "onehot" or not isinstance(step.state, dict):
            continue
        for column, encoder in step.state.items():
            try:
                names = list(encoder.get_feature_names_out([column]))
                categories = list(encoder.categories_[0])
                drop = getattr(encoder, "drop_idx_", None)
                if drop is not None and drop[0] is not None:
                    categories.pop(int(drop[0]))
            except Exception:  # noqa: BLE001  對不起來就不還原
                continue
            if len(names) != len(categories):
                continue
            for name, value in zip(names, categories):
                out[str(name)] = [str(column), "缺值" if not isinstance(value, str) and pd.isna(value) else str(value)]
    return out


def widen_onehot(fitted: Any, frame: pd.DataFrame, train_out: pd.DataFrame) -> pd.DataFrame:
    """One-Hot 的欄位集合以整份資料決定：只出現 1～2 次的類別在切分後可能不在訓練列裡，
    原本那一欄就會消失（訓練失敗「前處理後找不到特徵欄位」）。這裡把整份資料出現過的類別補進擬合好的編碼器
    （只有類別名稱，不含任何統計量，不會洩漏），訓練列缺的欄補 0。訓練列已有的類別順序不變，
    「移除第一個類別」移除的仍是同一類。"""
    if not isinstance(fitted, FittedPipeline):
        return train_out
    from sklearn.preprocessing import OneHotEncoder

    added: list[str] = []
    for step in fitted.steps:
        if step.id != "onehot" or not isinstance(step.state, dict):
            continue
        for column, encoder in list(step.state.items()):
            if column not in frame.columns:
                continue
            known = list(encoder.categories_[0])
            missing_known = [v for v in known if not isinstance(v, str) and pd.isna(v)]
            known = [v for v in known if isinstance(v, str) or not pd.isna(v)]
            if any(not isinstance(v, str) for v in known):
                continue        # 數字或是否欄位的 One-Hot：類別型別與原始資料不一定相同，不擴充
            values = [v for v in frame[column].dropna().unique() if isinstance(v, str)]
            extra = sorted(set(values) - set(known))
            if not extra:
                continue
            categories = known + extra + missing_known
            try:
                wider = OneHotEncoder(categories=[np.array(categories, dtype=object)], sparse_output=False,
                                      drop=encoder.drop, handle_unknown="ignore")
                wider.fit(pd.DataFrame({column: pd.Series(categories, dtype=object)}))
            except Exception:  # noqa: BLE001  擴充失敗時維持原本的編碼器（缺的欄由 feature_matrix 補 0）
                continue
            step.state[column] = wider
            added += [str(n) for n in wider.get_feature_names_out([column]) if n not in train_out.columns]
    if added:
        train_out = train_out.assign(**{c: np.zeros(len(train_out), dtype="int64") for c in added})
        fitted.output_columns = list(fitted.output_columns) + [c for c in added if c not in fitted.output_columns]
    return train_out


def class_labels(y: pd.Series) -> pd.Series:
    """分類的類別一律是文字；數值 Target 是整數時寫成「1」而不是「1.0」（前處理的補值、標準化會把整數欄轉成小數）。"""
    if pd.api.types.is_bool_dtype(y) or not pd.api.types.is_numeric_dtype(y):
        return pd.Series([v if pd.isna(v) else str(v) for v in y], index=y.index, dtype=object)
    values = pd.to_numeric(y, errors="coerce")
    finite = values.dropna()
    if len(finite) and np.all(np.isclose(finite, np.round(finite))):
        return pd.Series([np.nan if pd.isna(v) else str(int(round(v))) for v in values], index=y.index, dtype=object)
    return pd.Series([np.nan if pd.isna(v) else str(v) for v in values], index=y.index, dtype=object)


MISSING_STRATEGIES = ("impute", "drop")


def missing_of(config: dict) -> str:
    """缺值處理方式；沒有 missing 的舊設定是 drop（不使用含缺值的病人）。"""
    value = (config.get("tabular") or {}).get("missing") or "drop"
    return value if value in MISSING_STRATEGIES else "drop"


def build_model(estimator: Any, x: pd.DataFrame, missing: str = "drop", *, scale: bool = False) -> Any:
    """有文字／類別特徵時，把估計器包成 Pipeline（OneHotEncoder → 估計器）。只用 scikit-learn 的類別，
    所以 model.pkl 在平台外只要 scikit-learn 就能載入；沒看過的類別編成全 0（handle_unknown="ignore"）。
    missing="impute" 時先補值：數字補中位數、文字補最常見的值（SimpleImputer，以訓練資料擬合）。
    scale=True（SVM、KNN、神經網路、Ridge、Lasso 這類受數值大小影響的演算法）時，在估計器前面加標準化
    （StandardScaler，以訓練資料的平均與標準差，在 model.pkl 內），使用者不必先自己標準化。
    不補值、沒有文字特徵也不標準化時維持原本的估計器，與先前產出的模型檔相同。"""
    cats = categorical_columns(x)
    from sklearn.pipeline import Pipeline

    tail = [("model", estimator)]
    if scale:
        from sklearn.preprocessing import StandardScaler

        tail.insert(0, ("scale", StandardScaler()))
    if missing != "impute" and not cats:
        return Pipeline(tail) if scale else estimator
    from sklearn.compose import ColumnTransformer
    from sklearn.impute import SimpleImputer
    from sklearn.preprocessing import OneHotEncoder

    def onehot():
        return OneHotEncoder(handle_unknown="ignore", sparse_output=False)

    if missing != "impute":
        encode = ColumnTransformer([("onehot", onehot(), cats)], remainder="passthrough",
                                   verbose_feature_names_out=False)
        return Pipeline([("encode", encode), *tail])
    numbers = [c for c in x.columns if c not in cats]
    parts = []
    if numbers:
        parts.append(("number", SimpleImputer(strategy="median", keep_empty_features=True), numbers))
    if cats:
        parts.append(("category", Pipeline([("fill", SimpleImputer(strategy="most_frequent", keep_empty_features=True)),
                                            ("onehot", onehot())]), cats))
    prepare = ColumnTransformer(parts, remainder="drop", verbose_feature_names_out=False)
    return Pipeline([("prepare", prepare), *tail])


# ---------------------------------------------------------------- 演算法的超參數換成 scikit-learn 的參數
# 訓練設定用醫護人員看得懂的名稱（例如「樹的數量」n_estimators），有些演算法在 scikit-learn 裡叫別的名字。

def hist_gradient_boosting_params(hp: dict) -> dict:
    """直方圖梯度提升：樹的數量在 scikit-learn 叫 max_iter；不提早停止（結果只跟資料與種子有關）。"""
    hp = dict(hp)
    return {"max_iter": hp.pop("n_estimators", 100), "early_stopping": False, **hp}


def knn_params(hp: dict) -> dict:
    hp = dict(hp)
    weights = "distance" if hp.pop("distance_weighting", False) else "uniform"
    return {"n_neighbors": 5, **hp, "weights": weights}


def mlp_params(hp: dict) -> dict:
    """神經網路：一層隱藏層，hidden_units 是這層的神經元數。"""
    hp = dict(hp)
    return {"hidden_layer_sizes": (int(hp.pop("hidden_units", 64)),), "max_iter": 500, **hp}


def fill_values(model: Any) -> dict[str, Any]:
    """補值模型在訓練資料上學到的補值（欄位 → 中位數或最常見的值）；不是補值模型時為空。"""
    prepare = getattr(model, "named_steps", {}).get("prepare")
    if prepare is None:
        return {}
    out: dict[str, Any] = {}
    for name, part, columns in prepare.transformers_:
        imputer = part if name == "number" else getattr(part, "named_steps", {}).get("fill") if name == "category" else None
        if imputer is None:
            continue
        for column, value in zip(columns, imputer.statistics_):
            out[column] = value.item() if hasattr(value, "item") else value
    return out


def usable_rows(x: pd.DataFrame, y: pd.Series | None = None, missing: str = "drop") -> pd.Series:
    """可用的列：目標欄位不能缺；不補值時特徵也不能缺。"""
    ok = pd.Series(True, index=x.index) if missing == "impute" else x.notna().all(axis=1)
    return ok & y.notna() if y is not None else ok


def validation_of(config: dict) -> dict:
    """驗證方式：沒有 validation 的舊設定一律是固定比例切分、隨機切分。"""
    value = config.get("validation") or {"method": "holdout"}
    split = {}
    if value.get("split_by") in ("stratified", "group", "column"):
        split = {"split_by": value["split_by"]}
        if value["split_by"] == "group":
            split["group_column"] = value["group_column"]
        if value["split_by"] == "column":
            split["split_column"] = value["split_column"]
    if value.get("method") == "kfold":
        return {"method": "kfold", "folds": int(value.get("folds", 5)), **split}
    return {"method": "holdout", **split}


def tabular_spec(config: dict) -> dict:
    """前處理用的設定：篩選與抽樣已在切分前套用到整份資料，這裡不再擬合。"""
    _, rest = split_selection(config["tabular"].get("steps") or [])
    return {**config["tabular"], "steps": rest, "missing": missing_of(config),
            "classify": config.get("kind") == "tabular_classification"}


def group_keys(frame: pd.DataFrame, column: str) -> list[str]:
    """每一列的分組鍵；缺值的列各自一組（不會把所有缺值的病人綁在一起）。"""
    if column not in frame.columns:
        raise TabularError(f"分組切分的欄位「{column}」不在資料裡", code="column_not_found")
    values = frame[column]
    return [f"\0row{i}" if pd.isna(v) else str(v) for i, v in enumerate(values)]


# 「依欄位切分」：資料裡已經標好每位病人屬於哪一份（例如 split 欄的 train／test）；大小寫與前後空白不計
SPLIT_VALUES = {"train": "train", "training": "train", "訓練": "train", "訓練集": "train",
                "validation": "validation", "valid": "validation", "val": "validation", "驗證": "validation",
                "驗證集": "validation", "test": "test", "testing": "test", "測試": "test", "測試集": "test"}


def column_split(frame: pd.DataFrame, column: str) -> dict[str, list[int]]:
    """依欄位的值切分：train／validation／test（也接受「訓練／驗證／測試」）；比例設定不適用。"""
    if column not in frame.columns:
        raise TabularError(f"切分欄位「{column}」不在資料裡（要用原始資料的欄位，例如 split）",
                           code="column_not_found")
    rows: dict[str, list[int]] = {"train": [], "validation": [], "test": []}
    unknown: list[str] = []
    for i, value in enumerate(frame[column]):
        name = None if pd.isna(value) else SPLIT_VALUES.get(str(value).strip().lower())
        if name is None:
            shown = "空白" if pd.isna(value) or not str(value).strip() else str(value)
            if shown not in unknown:
                unknown.append(shown)
            continue
        rows[name].append(i)
    if unknown:
        raise TabularError(f"切分欄位「{column}」有無法辨識的值：{'、'.join(unknown[:5])}；"
                           "每一列要填 train（訓練）、validation（驗證）或 test（測試）", code="invalid_value")
    if not rows["train"]:
        raise TabularError(f"切分欄位「{column}」沒有標成 train（訓練）的列，無法訓練", code="not_enough_rows")
    return rows


def split_frame(frame: pd.DataFrame, config: dict, target: str, seed: int) -> dict[str, list[int]]:
    """依切分方式把列（位置）分成訓練、驗證、測試。"""
    validation, ratios = validation_of(config), config["split"]
    split_by = validation.get("split_by", "random")
    if split_by == "column":
        return column_split(frame, validation["split_column"])
    if split_by == "group":
        keys = group_keys(frame, validation["group_column"])
        if len(set(keys)) < 2:
            raise TabularError("分組欄位只有一個值，無法分組切分", code="not_enough_rows")
        parts = runtime.split_groups(keys, ratios, seed)
        where = {key: name for name, part in parts.items() for key in part}
        rows: dict[str, list[int]] = {"train": [], "validation": [], "test": []}
        for i, key in enumerate(keys):
            rows[where[key]].append(i)
        return rows
    if split_by == "stratified":
        labels = frame[target].astype(str).to_numpy() if target in frame.columns else np.array([""] * len(frame))
        rows = {"train": [], "validation": [], "test": []}
        for label in sorted(set(labels)):
            members = np.flatnonzero(labels == label)
            part = runtime.split_rows(len(members), ratios, seed)
            for name, positions in part.items():
                rows[name] += [int(members[k]) for k in positions]
        return {name: sorted(v) for name, v in rows.items()}
    return runtime.split_rows(len(frame), ratios, seed)


def make_folds(frame: pd.DataFrame, pool: list[int], target: str, folds: int, seed: int,
               classify: bool, group_column: str | None = None) -> tuple[list[list[int]], bool]:
    """把交叉驗證用的列（原始列號）分成 K 折，回傳每折的驗證列與是否分層。
    分類且每一類至少 K 筆時用分層 K 折（每折的類別比例接近全體），否則用一般 K 折。
    有分組欄位時同一組的列一定在同一折（分類時盡量分層：StratifiedGroupKFold）。"""
    from sklearn.model_selection import KFold, StratifiedKFold

    if group_column:
        return _group_folds(frame, pool, target, folds, seed, classify, group_column)
    if len(pool) < folds:
        raise TabularError(f"可用於交叉驗證的資料只有 {len(pool)} 筆，無法做 {folds} 折交叉驗證",
                           code="not_enough_rows")
    positions = np.zeros(len(pool))
    stratified = False
    parts = None
    if classify and target in frame.columns:
        y = frame[target].iloc[pool].astype(str).to_numpy()
        counts = pd.Series(y).value_counts()
        if len(counts) >= 2 and counts.min() >= folds:
            parts = StratifiedKFold(folds, shuffle=True, random_state=seed).split(positions, y)
            stratified = True
    if parts is None:
        parts = KFold(folds, shuffle=True, random_state=seed).split(positions)
    return [sorted(int(pool[i]) for i in validation) for _, validation in parts], stratified


def _group_folds(frame: pd.DataFrame, pool: list[int], target: str, folds: int, seed: int, classify: bool,
                 group_column: str) -> tuple[list[list[int]], bool]:
    from sklearn.model_selection import GroupKFold, StratifiedGroupKFold

    keys = np.array(group_keys(frame, group_column), dtype=object)[pool]
    if len(set(keys)) < folds:
        raise TabularError(f"分組欄位「{group_column}」只有 {len(set(keys))} 組，無法做 {folds} 折交叉驗證",
                           code="not_enough_rows")
    positions = np.zeros(len(pool))
    stratified = False
    parts = None
    if classify and target in frame.columns:
        y = frame[target].iloc[pool].astype(str).to_numpy()
        if pd.Series(y).nunique() >= 2 and pd.Series(y).value_counts().min() >= folds:
            parts = StratifiedGroupKFold(folds, shuffle=True, random_state=seed).split(positions, y, keys)
            stratified = True
    if parts is None:
        # GroupKFold 不洗牌：先依種子把組名對應到亂數，結果只跟資料、折數、種子有關
        order = {g: i for i, g in enumerate(np.random.RandomState(seed).permutation(sorted(set(keys))))}
        parts = GroupKFold(folds).split(positions, groups=[order[k] for k in keys])
    return [sorted(int(pool[i]) for i in validation) for _, validation in parts], stratified


def _xy(part: pd.DataFrame, spec: dict, onehot: dict | None = None) -> tuple[tuple[pd.DataFrame, pd.Series, int], dict]:
    """回傳 ((X, y, 未使用的列數), 這個切分的缺值統計；kept 是用到的列在這一份裡的位置)。"""
    if spec["target"] not in part.columns:
        raise TabularError(f"前處理後找不到目標欄位「{spec['target']}」", code="column_not_found")
    missing = spec.get("missing") or "drop"
    x, y = feature_matrix(part, spec["features"], onehot), part[spec["target"]]
    if spec.get("classify"):
        y = class_labels(y)
    keep = usable_rows(x, y, missing)
    has_target = y.notna()
    gaps = x.isna().any(axis=1)
    counts = {"missing_target": int((~has_target).sum()),
              "missing_feature": int((has_target & gaps & ~keep).sum()),
              "filled": int((keep & gaps).sum()),
              "columns": {c: int(n) for c, n in x[has_target].isna().sum().items() if n},
              "kept": [int(i) for i in np.flatnonzero(keep.to_numpy())]}
    return (x[keep].reset_index(drop=True), y[keep].reset_index(drop=True), int((~keep).sum())), counts


EMPTY_COUNTS = {"missing_target": 0, "missing_feature": 0, "filled": 0, "columns": {}, "kept": []}


def apply_labels(frame: pd.DataFrame, config: dict) -> pd.DataFrame:
    """匯入控制的「標註」環節（labels.py 的 build_labels）。沒有 labels.py 時原樣傳回。
    這個環節只能新增或修改目標欄位、刪除列；其他欄位推論時沒有這段程式，所以不能改。"""
    module = runtime.stage_module("labels")
    if module is None:
        return frame
    spec = config["tabular"]
    target = spec["target"]
    out = module.build_labels(frame.copy(), {"target": target, "features": list(spec["features"])})
    if not isinstance(out, pd.DataFrame):
        raise TypeError(f"labels.py 的 build_labels 必須回傳 DataFrame，實際是 {type(out).__name__}")
    if target not in out.columns:
        raise ValueError(f"labels.py 執行後找不到目標欄位「{target}」")
    added = [str(c) for c in out.columns if c not in frame.columns and c != target]
    if added:
        raise ValueError(f"labels.py 新增了欄位「{'、'.join(added)}」，這個環節只能改 Target 與刪除列")
    if out.index.has_duplicates or not out.index.isin(frame.index).all():
        raise ValueError("labels.py 新增了資料列，這個環節只能改 Target 與刪除列")
    for column in frame.columns:
        if column != target and (column not in out.columns or not out[column].equals(frame.loc[out.index, column])):
            raise ValueError(f"labels.py 改動了特徵欄位「{column}」，這個環節只能改 Target 與刪除列")
    return out.reset_index(drop=True)


def fit_preprocess(train: pd.DataFrame, spec: dict) -> tuple[Any, pd.DataFrame]:
    """在訓練資料上擬合前處理。匯入控制的「前處理」環節（preprocess.py 的 fit_transform）有就用它，
    否則用平台的步驟（tabular.fitted.fit_pipeline）。"""
    module = runtime.stage_module("preprocess")
    if module is None:
        return fit_pipeline(train, spec.get("steps") or [])
    result = module.fit_transform(train, {"steps": spec.get("steps") or [], "missing": spec.get("missing")})
    if not isinstance(result, tuple) or len(result) != 2 or not isinstance(result[1], pd.DataFrame) \
            or not callable(getattr(result[0], "transform", None)):
        raise TypeError("preprocess.py 的 fit_transform 必須回傳 (轉換器, DataFrame)，轉換器要有 transform(frame)")
    return result


def is_custom_preprocess(fitted: Any) -> bool:
    """前處理不是平台的步驟（匯入的 preprocess.py 自己寫的轉換器）：模型只能下載，不能在平台推論或部署。"""
    return not isinstance(fitted, FittedPipeline)


def _fit_transform(frame: pd.DataFrame, rows: dict[str, list[int]], spec: dict):
    fitted, train_out = fit_preprocess(frame.iloc[rows["train"]].reset_index(drop=True), spec)
    train_out = widen_onehot(fitted, frame, train_out)
    onehot = onehot_sources(fitted)
    data, counts = {}, {}
    data["train"], counts["train"] = _xy(train_out, spec, onehot)
    for name in rows:
        if name == "train":
            continue
        if rows[name]:
            data[name], counts[name] = _xy(fitted.transform(frame.iloc[rows[name]].reset_index(drop=True)), spec,
                                           onehot)
        else:   # 比例為 0 的切分（K 折時的驗證集）：前處理不能套用在 0 列上，直接給空的資料
            data[name] = (pd.DataFrame({c: pd.Series(dtype="float64") for c in spec["features"]}),
                          pd.Series(dtype="float64"), 0)
            counts[name] = EMPTY_COUNTS
    return fitted, data, counts


def data_summary(prepared: dict) -> dict:
    """metrics.json 的 data：用了幾位病人、因為什麼沒用、補值幾位、各特徵的缺值數（訓練＋驗證＋測試）。"""
    counts = prepared["counts"]
    columns: dict[str, int] = {}
    for part in counts.values():
        for c, n in part["columns"].items():
            columns[c] = columns.get(c, 0) + n
    return {"missing": prepared["missing"], "total": prepared["frame_rows"],
            "used": {name: len(part[0]) for name, part in prepared["data"].items()},
            "left_out": {name: {"missing_target": c["missing_target"], "missing_feature": c["missing_feature"]}
                         for name, c in counts.items()},
            "filled": {name: c["filled"] for name, c in counts.items()},
            "missing_columns": dict(sorted(columns.items())),
            **({"selected_from": prepared["selected_from"]} if prepared.get("selected_from") is not None else {})}


def prepare(config: dict, data_dir: Path) -> dict[str, Any]:
    """回傳各切分前處理後的 (X, y)、擬合好的前處理、切分的列索引。
    K 折交叉驗證時，訓練與驗證的列合併成交叉驗證用的資料（最後的模型也用它訓練），測試列照樣保留。"""
    manifest = runtime.load_manifest(data_dir)
    spec = tabular_spec(config)
    frame = apply_labels(load_frame(data_dir, manifest), config)
    selection, _ = split_selection(config["tabular"].get("steps") or [])
    before = len(frame)
    if selection:   # 篩選與抽樣：切分前套用在整份資料，訓練／驗證／測試都是篩選後的病人
        frame = apply_pipeline(frame, selection)
    seed = int(config["seed"])
    validation = validation_of(config)
    rows = split_frame(frame, config, spec["target"], seed)
    no_target = 0
    if spec["target"] in frame.columns:
        # 目標欄位有缺值的病人一律不使用：在擬合前處理前就從各份去掉（列號仍是原始資料的列號），
        # 否則「平均數補值」這類套用到所有欄位的步驟會把 Target 的缺值也補上，變成多出一類或「Input contains NaN」
        has_target = frame[spec["target"]].notna().to_numpy()
        no_target = int((~has_target).sum())
        if no_target:
            rows = {name: [r for r in part if has_target[r]] for name, part in rows.items()}
    folds, stratified = None, validation.get("split_by") == "stratified"
    if validation["method"] == "kfold":
        pool = sorted(rows["train"] + rows["validation"])
        rows = {"train": pool, "validation": [], "test": rows["test"]}
        folds, stratified = make_folds(frame, pool, spec["target"], validation["folds"], seed,
                                       classify=config["kind"] == "tabular_classification",
                                       group_column=validation.get("group_column"))
    fitted, data, counts = _fit_transform(frame, rows, spec)
    if no_target:
        counts["train"] = {**counts["train"], "missing_target": counts["train"]["missing_target"] + no_target}
    if len(data["train"][0]) < 2:
        raise TabularError("訓練資料去掉含缺值的列後不足 2 筆", code="not_enough_rows")
    return {"manifest": manifest, "fitted": fitted, "rows": rows, "data": data, "frame_rows": len(frame),
            "frame": frame, "folds": folds, "stratified": stratified, "counts": counts, "missing": spec["missing"],
            "selected_from": before if selection else None}


def fold_data(config: dict, prepared: dict):
    """逐折產生資料：前處理只在該折的訓練列上擬合，再套用到該折的驗證列（不洩漏）。"""
    spec, frame, pool = tabular_spec(config), prepared["frame"], prepared["rows"]["train"]
    for validation_rows in prepared["folds"] or []:
        held = set(validation_rows)
        train_rows = [r for r in pool if r not in held]
        fitted, data, _ = _fit_transform(frame, {"train": train_rows, "validation": validation_rows}, spec)
        yield {"fitted": fitted, "train_rows": train_rows, "validation_rows": validation_rows, **data}


def cross_validate(config: dict, prepared: dict, score: Callable[..., dict]) -> dict:
    """K 折交叉驗證：score(x_train, y_train, x_validation, y_validation) 回傳該折的指標；
    結果是每個指標的平均、標準差（母體標準差）與各折數值。某一折算不出來的指標（例如只有一類時的 AUC）不列。"""
    per_fold = []
    for fold in fold_data(config, prepared):
        (xt, yt, _), (xv, yv, _) = fold["train"], fold["validation"]
        if len(xt) < 2 or len(xv) == 0:
            raise TabularError("交叉驗證的某一折去掉含缺值的列後資料不足，請減少折數或增加資料",
                               code="not_enough_rows")
        per_fold.append(score(xt, yt, xv, yv))
    out: dict[str, Any] = {"method": "kfold", "folds": len(per_fold), "stratified": prepared["stratified"],
                           "rows": len(prepared["rows"]["train"])}
    for name in per_fold[0]:
        values = [fold.get(name) for fold in per_fold]
        if all(v is not None for v in values):
            out[name] = {"mean": float(np.mean(values)), "std": float(np.std(values)),
                         "values": [float(v) for v in values]}
    return out


# ---------------------------------------------------------------- 指標

def binary_auc(model: Any, x: pd.DataFrame, y: pd.Series) -> float | None:
    """二元分類的 AUC；不是二元或資料只有一類時回傳 None。"""
    from sklearn.metrics import roc_auc_score

    classes = [str(c) for c in model.classes_]
    truth = y.astype(str)
    if len(classes) != 2 or truth.nunique() != 2 or not set(truth) <= set(classes):
        return None
    return float(roc_auc_score(truth == classes[1], model.predict_proba(x)[:, 1]))


def majority_label(y: pd.Series) -> str:
    """最常見的類別（同數時取排序在前者）：「全部都猜這一類」是分類的比較基準。"""
    counts = y.astype(str).value_counts()
    return str(sorted(counts[counts == counts.max()].index)[0])


def classification_metrics(model: Any, x: pd.DataFrame, y: pd.Series, *, majority: str | None = None) -> dict:
    """準確率、F1；二元分類另有 AUC、敏感度、特異度（陽性＝排序後的第二類，例如 0／1 的 1）；
    給了 majority 時另算「全部都猜最常見類別」的準確率（baseline_accuracy）。"""
    from sklearn.metrics import accuracy_score, f1_score

    truth, predicted = y.astype(str), pd.Series(model.predict(x)).astype(str).to_numpy()
    out = {"accuracy": float(accuracy_score(truth, predicted)),
           "f1_macro": float(f1_score(truth, predicted, average="macro", zero_division=0))}
    auc = binary_auc(model, x, y)
    if auc is not None:
        out["auc"] = auc
    classes = [str(c) for c in model.classes_]
    if len(classes) == 2:
        positive = truth.to_numpy() == classes[1]
        hit = predicted == classes[1]
        if positive.any():
            out["sensitivity"] = float((hit & positive).sum() / positive.sum())
        if (~positive).any():
            out["specificity"] = float((~hit & ~positive).sum() / (~positive).sum())
    if majority is not None:
        out["baseline_accuracy"] = float((truth == majority).mean())
    return out


def regression_metrics(model: Any, x: pd.DataFrame, y: pd.Series, *, mean: float | None = None) -> dict:
    """R²、MAE、RMSE；給了訓練資料的平均值時另算「每次都猜平均值」的 RMSE（baseline_rmse）。"""
    from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score

    predicted, truth = model.predict(x), y.astype("float64")
    out = {"r2": float(r2_score(truth, predicted)) if len(x) > 1 else None,
           "mae": float(mean_absolute_error(truth, predicted)),
           "rmse": float(np.sqrt(mean_squared_error(truth, predicted)))}
    if mean is not None:
        out["baseline_rmse"] = float(np.sqrt(np.mean((truth - mean) ** 2)))
    return out


MAX_INPUT_SAMPLE = 5000


def minimal_inputs(fitted: Any, frame: pd.DataFrame, features: list[str], target: str) -> list[str] | None:
    """推論時真正要提供的原始欄位：模型用到的特徵，以及算出這些特徵要讀的欄位。
    前處理步驟選「所有適用欄位」時（例如對全部數值欄補值），每一欄都會被列為步驟的欄位，表單與 curl 範例
    就會列出 40 幾欄（含存活時間、死亡這類結果欄）。這裡逐欄試著拿掉，特徵完全不變的欄位就不需要。
    無法判斷（自訂前處理、試算失敗）時回傳 None，沿用 needed_columns 的舊算法。"""
    if not isinstance(fitted, FittedPipeline) or not len(frame):
        return None
    candidates = needed_columns({"pipeline": fitted, "features": features, "target": target})
    sample = frame.head(MAX_INPUT_SAMPLE)
    onehot = onehot_sources(fitted)

    def features_without(columns: list[str]) -> pd.DataFrame:
        out = fitted.transform(sample.drop(columns=columns), optional={*columns, target})
        return feature_matrix(out, features, onehot)

    try:
        base = features_without([])
    except Exception:  # noqa: BLE001
        return None
    same = lambda x: x.shape == base.shape and x.astype(object).where(x.notna(), None).equals(  # noqa: E731
        base.astype(object).where(base.notna(), None))
    keep: list[str] = []
    for column in candidates:
        if column in features or column not in sample.columns:
            keep.append(column)
            continue
        try:
            if same(features_without([column])):
                continue
        except Exception:  # noqa: BLE001  拿掉就算不出來：需要這一欄
            pass
        keep.append(column)
    dropped = [c for c in candidates if c not in keep]
    if dropped:
        try:
            if not same(features_without(dropped)):
                return None
        except Exception:  # noqa: BLE001
            return None
    return keep


def input_spec(prepared: dict, spec: dict, inputs: list[str] | None = None) -> list[dict]:
    """推論時要提供的原始欄位與可填的值（模型卡用，網頁的「試用預測」依此產生表單）。"""
    frame = prepared["frame"]
    out = []
    if is_custom_preprocess(prepared["fitted"]):     # 自訂前處理：不知道它讀哪些欄位，只列原始資料裡有的特徵
        names = [c for c in spec["features"] if c in frame.columns]
    else:
        names = needed_columns({"pipeline": prepared["fitted"], "features": spec["features"],
                                "target": spec["target"], **({"inputs": inputs} if inputs is not None else {})})
    for name in names:
        col = frame[name]
        if pd.api.types.is_bool_dtype(col):
            out.append({"name": name, "type": "category", "values": ["false", "true"]})
        elif pd.api.types.is_numeric_dtype(col):
            values = col.dropna()
            out.append({"name": name, "type": "number",
                        "min": _r(values.min()) if len(values) else None,
                        "max": _r(values.max()) if len(values) else None})
        else:
            values = sorted({str(v) for v in col.dropna()})
            out.append({"name": name, "type": "category", "values": values[:50]})
    return out


# ---------------------------------------------------------------- 結果圖表（charts.json；不進模型檔）

MAX_POINTS = 500
MAX_ROC_POINTS = 200
IMPORTANCE_REPEATS = 5


def _r(value: Any) -> float | None:
    value = float(value)
    return round(value, 6) if np.isfinite(value) else None


def _evenly(n: int, limit: int) -> list[int]:
    """n 個點超過 limit 時以固定間隔取樣（含頭尾），結果只跟 n 有關。"""
    if n <= limit:
        return list(range(n))
    return sorted({int(i) for i in np.linspace(0, n - 1, limit).round()})


def chart_subset(prepared: dict) -> str:
    """圖表用的資料：測試集有資料用測試集，否則驗證集，再否則訓練集。"""
    for name in ("test", "validation", "train"):
        if len(prepared["data"][name][0]):
            return name
    return "train"


def _importance(model: Any, x: pd.DataFrame, y: pd.Series, scoring: str, seed: int) -> dict | None:
    """permutation importance：把一個特徵的值打亂後分數掉多少；與演算法無關。"""
    from sklearn.inspection import permutation_importance

    if len(x) < 2:
        return None
    result = permutation_importance(model, x, y, scoring=scoring, n_repeats=IMPORTANCE_REPEATS,
                                    random_state=seed, n_jobs=1)
    items = [{"feature": str(name), "mean": _r(mean) if _r(mean) is not None else 0.0,
              "std": _r(std) if _r(std) is not None else 0.0}
             for name, mean, std in zip(x.columns, result.importances_mean, result.importances_std)]
    items.sort(key=lambda item: (-item["mean"], item["feature"]))
    return {"method": "permutation", "metric": scoring, "repeats": IMPORTANCE_REPEATS, "items": items}


ID_NAMES = ("病歷號", "病歷號碼", "patient_id", "patientid", "patient", "mrn", "chart_no", "chartno", "id")


def id_column(frame: pd.DataFrame, exclude: set[str]) -> str | None:
    """逐筆預測表用來認人的欄位：名稱像病歷號的欄，否則第一個每列都不同的文字欄；都沒有時 None（只列第幾筆）。"""
    for c in frame.columns:
        if str(c).strip().lower() in ID_NAMES and c not in exclude:
            return str(c)
    for c in frame.columns:
        col = frame[c]
        if c not in exclude and col.dtype == object and col.notna().all() and col.is_unique:
            return str(c)
    return None


def prediction_rows(config: dict, prepared: dict, model: Any, subset: str) -> dict | None:
    """結果頁的逐筆預測表（圖表用的那一份，通常是測試集）：病歷號、實際、預測、機率。
    二元分類的機率是陽性類別（classes_[1]）的機率，多類別是預測那一類的機率，迴歸沒有機率。"""
    x, y, _ = prepared["data"][subset]
    if not len(x):
        return None
    frame = prepared["frame"]
    positions = [prepared["rows"][subset][k] for k in prepared["counts"][subset].get("kept", [])]
    removed = subset == "train" and any(getattr(step, "mode", "") == "train_only"
                                        for step in getattr(prepared["fitted"], "steps", []))
    if removed or len(positions) != len(x):    # 訓練列經過刪列步驟時對不回原始列：不帶病歷號，只列順序
        positions = [None] * len(x)
    spec = config["tabular"]
    column = id_column(frame, {spec["target"], *spec["features"]})
    keep = _evenly(len(x), MAX_POINTS)
    predicted = list(model.predict(x))
    classify = config["kind"] == "tabular_classification"
    proba = model.predict_proba(x) if classify and hasattr(model, "predict_proba") else None
    classes = [str(c) for c in model.classes_] if classify else []
    rows = []
    for i in keep:
        position = positions[i]
        ident = (None if column is None or position is None or pd.isna(frame[column].iloc[position])
                 else str(frame[column].iloc[position]))
        p = predicted[i]
        row: dict[str, Any] = {"row": None if position is None else int(position) + 1, "id": ident,
                               "actual": str(y.iloc[i]) if classify else _r(y.iloc[i]),
                               "predicted": str(p) if classify else _r(p)}
        if proba is not None:
            row["probability"] = _r(proba[i][1] if len(classes) == 2 else np.max(proba[i]))
        rows.append(row)
    return {"subset": subset, "id_column": column, "total": len(x), "sampled": len(keep) < len(x),
            "probability": None if proba is None else ("positive" if len(classes) == 2 else "predicted"),
            **({"positive": classes[1]} if proba is not None and len(classes) == 2 else {}), "rows": rows}


def charts(config: dict, prepared: dict, model: Any) -> dict:
    from sklearn.metrics import confusion_matrix, roc_curve

    subset = chart_subset(prepared)
    x, y, _ = prepared["data"][subset]
    seed = int(config["seed"])
    out: dict[str, Any] = {"version": 1, "kind": config["kind"], "subset": subset, "rows": len(x),
                           "confusion_matrix": None, "roc": None, "feature_importance": None, "regression": None,
                           "predictions": None}
    if not len(x):
        return out
    if config["kind"] == "tabular_classification":
        truth = y.astype(str)
        classes = [str(c) for c in model.classes_]
        labels = classes + sorted(set(truth) - set(classes))
        matrix = confusion_matrix(truth, model.predict(x), labels=labels)
        out["confusion_matrix"] = {"labels": labels, "matrix": [[int(v) for v in row] for row in matrix]}
        auc = binary_auc(model, x, truth)
        if auc is not None:
            fpr, tpr, _ = roc_curve(truth == classes[1], model.predict_proba(x)[:, 1])
            keep = _evenly(len(fpr), MAX_ROC_POINTS)
            out["roc"] = {"positive": classes[1], "auc": _r(auc), "points": [[_r(fpr[i]), _r(tpr[i])] for i in keep]}
        out["feature_importance"] = _importance(model, x, truth, "accuracy", seed)
    else:
        truth = y.astype("float64").to_numpy()
        predicted = np.asarray(model.predict(x), dtype="float64")
        keep = _evenly(len(truth), MAX_POINTS)
        residuals = truth - predicted
        bins = min(20, max(5, int(np.ceil(np.sqrt(len(residuals))))))
        counts, edges = np.histogram(residuals, bins=bins)
        out["regression"] = {
            "points": [[_r(truth[i]), _r(predicted[i])] for i in keep], "total": len(truth),
            "sampled": len(keep) < len(truth),
            "residuals": [{"start": _r(edges[i]), "end": _r(edges[i + 1]), "count": int(counts[i])}
                          for i in range(len(counts))]}
        out["feature_importance"] = _importance(model, x, y.astype("float64"), "r2", seed)
    out["predictions"] = prediction_rows(config, prepared, model, subset)
    out["onehot"] = onehot_sources(prepared["fitted"]) or None     # 結果頁把 One-Hot 欄寫成「原始欄位＝值」
    return out


def save(out_dir: Path, *, config: dict, prepared: dict, model: Any, metrics: dict, card: dict,
         charts: dict | None = None, explain: dict | None = None) -> dict:
    """explain：推論時說明每位病人主要因素用的資料（tabularml.explain_state），存在 preprocess.pkl，不進 model.pkl。"""
    out_dir = Path(out_dir)
    with open(out_dir / "model.pkl", "wb") as fh:
        pickle.dump(model, fh, protocol=4)
    spec = config["tabular"]
    preprocess = {"pipeline": prepared["fitted"], "target": spec["target"], "features": spec["features"]}
    inputs = minimal_inputs(prepared["fitted"], prepared["frame"], spec["features"], spec["target"])
    if inputs is not None:
        preprocess["inputs"] = inputs
    if prepared["missing"] == "impute":     # 不補值時與先前的 preprocess.pkl 相同
        preprocess["missing"] = "impute"
    if explain is not None:
        preprocess["explain"] = explain
    with open(out_dir / "preprocess.pkl", "wb") as fh:
        pickle.dump(preprocess, fh, protocol=4)
    if charts is not None:
        runtime.write_json(out_dir / "charts.json", charts)
    dropped = {name: part[2] for name, part in prepared["data"].items()}
    splits = {"unit": "row", **prepared["rows"]}
    validation = validation_of(config)
    splits["split_by"] = validation.get("split_by", "random")
    if validation.get("group_column"):
        splits["group_column"] = validation["group_column"]
    if validation.get("split_column"):
        splits["split_column"] = validation["split_column"]
    if prepared.get("folds"):
        splits["folds"] = prepared["folds"]
    return runtime.finish(
        out_dir, config=config, manifest=prepared["manifest"], model_file="model.pkl", model_format="pkl",
        metrics=metrics, splits=splits,
        card={"target": spec["target"], "features": spec["features"], "algorithm": spec["algorithm"],
              "validation": validation_of(config), "missing": prepared["missing"],
              "inputs": input_spec(prepared, spec, inputs),
              "encoded_features": categorical_columns(prepared["data"]["train"][0]),
              **({"onehot": onehot} if (onehot := onehot_sources(prepared["fitted"])) else {}),
              **({"labels": spec["labels"]} if spec.get("labels") else {}),
              "rows": {"total": prepared["frame_rows"], "dropped_for_missing": dropped},
              **({"custom_preprocess": True} if is_custom_preprocess(prepared["fitted"]) else {}), **card},
        libraries=LIBRARIES)


def needed_columns(preprocess: dict) -> list[str]:
    """推論時必須提供的原始欄位：特徵，加上前處理步驟讀取的欄位（不含目標欄、只在訓練時刪列的步驟）。"""
    from tabular.preprocess import REGISTRY

    pipeline: FittedPipeline = preprocess["pipeline"]
    if preprocess.get("inputs") is not None:    # 訓練時算好的最小欄位（minimal_inputs）；舊模型沒有，照下面的算法
        return [c for c in preprocess["inputs"] if c != preprocess["target"]]
    wanted = list(preprocess["features"])
    for step in pipeline.steps:
        if step.mode not in ("train_only", "selection") and not REGISTRY[step.id].auto_all:
            wanted += step.columns
    raw = set(pipeline.input_columns)
    target = preprocess["target"]
    return [c for c in dict.fromkeys(wanted) if c in raw and c != target]


def model_input(preprocess: dict, frame: pd.DataFrame) -> tuple[pd.DataFrame, np.ndarray]:
    """原始資料 → 模型的輸入（套用訓練時擬合的前處理），以及每一列能不能預測（不補值時特徵不能有缺值）。"""
    pipeline: FittedPipeline = preprocess["pipeline"]
    optional = set(pipeline.input_columns) - set(needed_columns(preprocess))
    out = pipeline.transform(frame, optional=optional)
    if len(out) != len(frame):
        raise TabularError("前處理改變了列數，無法對回原始資料", code="row_count_changed")
    x = feature_matrix(out, preprocess["features"], onehot_sources(pipeline))
    return x, usable_rows(x, missing=preprocess.get("missing") or "drop").to_numpy()


def predict_frame(model: Any, preprocess: dict, frame: pd.DataFrame, *, with_probability: bool = False):
    """推論：套用訓練時擬合的前處理再預測。含缺值而無法預測的列回傳 None 與原因，不會少列。
    沒用到的原始欄位（例如病歷號、目標欄）可以不提供。
    with_probability=True 時另回傳每列「預測類別的機率」（分類模型；迴歸為 None）。"""
    x, ok = model_input(preprocess, frame)
    missing = preprocess.get("missing") or "drop"
    predictions: list = [None] * len(frame)
    probabilities: list[float | None] = [None] * len(frame)
    notes: list[str | None] = [None if good else "特徵含缺值，無法預測" for good in ok]
    if missing == "impute":
        filled, numbers = fill_values(model), set(x.columns) - set(categorical_columns(x))
        gaps = x.isna()
        for position in np.flatnonzero(gaps.any(axis=1).to_numpy()):
            parts = []
            for column in [c for c in x.columns if gaps.iloc[position][c]]:
                value = filled.get(column)
                if column in numbers:
                    how = "中位數" + ("" if value is None else f" {_r(value):g} ")
                else:
                    how = "最常見的值" + ("" if value is None else f"「{value}」")
                parts.append(f"{column} 缺值，已用訓練資料的{how}補上")
            notes[position] = "；".join(parts)
    if ok.any():
        values = model.predict(x[ok])
        for position, value in zip(np.flatnonzero(ok), values):
            predictions[position] = value.item() if hasattr(value, "item") else value
        if with_probability and hasattr(model, "predict_proba"):
            for position, row in zip(np.flatnonzero(ok), model.predict_proba(x[ok])):
                probabilities[position] = round(float(np.max(row)), 4)
    if with_probability:
        return predictions, notes, probabilities
    return predictions, notes
