"""訓練設定的驗證與正規化。

設定存檔前先正規化（補預設值、固定鍵的順序與型別），所以「存檔 → 重新載入」逐欄相同，
交給 Job 的 config.json 也由同一份資料產生。錯誤一律是 ConfigError（422，繁體中文）。
"""
from __future__ import annotations

import copy
from typing import Any

from tabular.errors import TabularError
from tabular.modeling_config import TargetFeatureConfig

CONFIG_VERSION = 1
IMAGE_KINDS = ("image_classification", "image_segmentation", "image_detection")
TABULAR_KINDS = ("tabular_classification", "tabular_regression")
KINDS = IMAGE_KINDS + TABULAR_KINDS
KIND_NAMES = {"image_classification": "影像分類", "image_segmentation": "影像分割", "image_detection": "物件偵測",
              "tabular_classification": "結構式分類", "tabular_regression": "結構式迴歸"}
MODEL_FORMAT = {kind: "h5" for kind in IMAGE_KINDS} | {kind: "pkl" for kind in TABULAR_KINDS}
EXECUTORS = ("template", "fake")

# 資料增強 6 項（位移分長、寬兩個設定值）：(名稱, 型別, 下限, 上限)
AUGMENTATION = {
    "rotation_range": ("旋轉角度範圍（度）", float, 0, 360),
    "width_shift_range": ("寬度位移比例", float, 0, 1),
    "height_shift_range": ("長度位移比例", float, 0, 1),
    "shear_range": ("Shear 角度範圍（度）", float, 0, 89),
    "zoom_range": ("Zoom 比例範圍", float, 0, 0.99),
    "horizontal_flip": ("水平翻轉", bool, None, None),
    "vertical_flip": ("垂直翻轉", bool, None, None),
}

# 影像的骨幹網路（選項型參數）：ImageNet 預訓練的 keras.applications 網路，或不預訓練的極小模型 simple。
# 第一個是該種類的預設值。名稱與 trainer/templates/imagekit.py 的 BACKBONES 相同。
BACKBONE_NAMES = {
    "densenet121": "DenseNet121（ImageNet 預訓練）",
    "efficientnetb0": "EfficientNetB0（ImageNet 預訓練，較小、較快）",
    "resnet50": "ResNet50（ImageNet 預訓練）",
    "simple": "簡易小模型（不預訓練，只適合快速測試）",
}
CHOICE_NAMES = dict(BACKBONE_NAMES)
PRETRAINED_MIN_SIZE = 32    # 預訓練骨幹的最小輸入
PRETRAINED_STRIDE = 32      # 分割、偵測的預訓練骨幹：Resize 必須是 32 的倍數


def _image_hyper(backbones: tuple[str, ...], epochs: int, batch_size: int) -> dict[str, tuple]:
    """影像的超參數。選項型參數寫成 (名稱, str, 選項, None, 預設值)。"""
    return {
        "backbone": ("骨幹網路", str, backbones, None, backbones[0]),
        "epochs": ("訓練回合數", int, 1, 1000, epochs),
        "batch_size": ("批次大小", int, 1, 1024, batch_size),
        "learning_rate": ("學習率", float, 1e-7, 1.0, 0.0001),
        "freeze_epochs": ("先凍結骨幹的回合數", int, 0, 1000, 2),
        "filters": ("卷積濾波器數（簡易小模型）", int, 1, 256, 8),
        "augmentation_copies": ("每張影像的增強份數", int, 0, 10, 1),
    }


_IMAGE_HYPER = _image_hyper(("densenet121", "efficientnetb0", "resnet50", "simple"), 20, 16)

# 結構式演算法（只用 scikit-learn，匯出的 model.pkl 平台外只要 scikit-learn 就能載入，TC-B05-06）。
# 第一個是沒指定時的預設。
_FOREST = {"n_estimators": ("樹的數量", int, 1, 2000, 50),
           "max_depth": ("最大深度", int, 1, 100, None),
           "min_samples_leaf": ("葉節點最少樣本數", int, 1, 1000, 1)}
_BOOSTING = {"n_estimators": ("樹的數量", int, 1, 2000, 50),
             "learning_rate": ("學習率", float, 1e-4, 10.0, 0.1),
             "max_depth": ("最大深度", int, 1, 32, 3)}
_HIST_BOOSTING = {"n_estimators": ("樹的數量", int, 1, 2000, 100),
                  "learning_rate": ("學習率", float, 1e-4, 10.0, 0.1),
                  "max_depth": ("最大深度", int, 1, 100, None),
                  "min_samples_leaf": ("葉節點最少樣本數", int, 1, 1000, 20)}
_EXTRA_TREES = _FOREST | {"n_estimators": ("樹的數量", int, 1, 2000, 100)}
_KNN = {"n_neighbors": ("參考的鄰居數（K）", int, 1, 200, 5),
        "distance_weighting": ("越近的鄰居越重要", bool, None, None, False)}
_MLP = {"hidden_units": ("神經元數量", int, 1, 1024, 64),
        "alpha": ("正則化強度", float, 0.0, 10.0, 0.0001),
        "max_iter": ("最大迭代次數", int, 10, 100000, 500)}
ALGORITHMS = {
    "tabular_classification": {
        "logistic_regression": {"C": ("正則化強度的倒數", float, 1e-6, 1e6, 1.0),
                                "max_iter": ("最大迭代次數", int, 10, 100000, 1000)},
        "random_forest": _FOREST,
        "gradient_boosting": _BOOSTING,
        "hist_gradient_boosting": _HIST_BOOSTING,
        "extra_trees": _EXTRA_TREES,
        "svm": {"C": ("正則化強度的倒數", float, 1e-6, 1e6, 1.0)},
        "knn": _KNN,
        "naive_bayes": {"var_smoothing": ("平滑量", float, 1e-15, 1.0, 1e-9)},
        "mlp": _MLP,
    },
    "tabular_regression": {
        "linear_regression": {"fit_intercept": ("包含截距", bool, None, None, True)},
        "random_forest": _FOREST,
        "gradient_boosting": _BOOSTING,
        "ridge": {"alpha": ("正則化強度", float, 0.0, 1e6, 1.0)},
        "lasso": {"alpha": ("正則化強度", float, 1e-6, 1e6, 0.1)},
        "hist_gradient_boosting": _HIST_BOOSTING,
        "extra_trees": _EXTRA_TREES,
        "svm": {"C": ("正則化強度的倒數", float, 1e-6, 1e6, 1.0),
                "epsilon": ("容許誤差", float, 0.0, 10.0, 0.1)},
        "knn": _KNN,
        "mlp": _MLP,
    },
}
HYPERPARAMETERS = {
    "image_classification": _IMAGE_HYPER,
    "image_segmentation": _image_hyper(("resnet50", "efficientnetb0", "densenet121", "simple"), 30, 8),
    "image_detection": _image_hyper(("resnet50", "efficientnetb0", "densenet121", "simple"), 40, 8) | {
        "max_boxes": ("每張影像最多方框數", int, 1, 100, 5),
        "score_threshold": ("方框信心門檻", float, 0.01, 0.99, 0.3)},
}
_FAKE_HYPER = {"fake_sleep_seconds": ("fake-trainer 等待秒數", float, 0, 600, 0)}
DEFAULT_SPLIT = {"train": 0.6, "validation": 0.2, "test": 0.2}
# 驗證方式（只限結構式）：固定比例切分或 K 折交叉驗證
FOLDS = ("交叉驗證折數（K）", int, 2, 10, 5)
VALIDATION_METHODS = [
    {"method": "holdout", "name": "固定比例切分",
     "help": "依上面的比例把資料分成訓練、驗證、測試三份，訓練一次。速度快，資料多（數千筆以上）時建議使用。"},
    {"method": "kfold", "name": "K 折交叉驗證",
     "help": "先保留測試集，其餘資料平均分成 K 份，輪流拿一份檢查、其他份訓練，共訓練 K 次再取平均。"
             "結果比較穩定，資料少（幾百筆）時建議使用；K 通常用 5。",
     "folds": {"minimum": FOLDS[2], "maximum": FOLDS[3], "default": FOLDS[4]}},
]
# 怎麼把病人分到訓練／驗證／測試（與 K 折的每一折）：隨機、依 Target 分層（只限分類）、依欄位分組
SPLIT_BY = [
    {"split_by": "random", "name": "隨機切分",
     "help": "依隨機種子打散後照比例切分。資料多、各類別人數差不多時使用。"},
    {"split_by": "stratified", "name": "依 Target 分層切分", "kinds": ["tabular_classification"],
     "help": "每一份（訓練、驗證、測試）裡各類別的比例都和全體相同。類別人數差很多（例如陽性只有 10%）時建議使用。"},
    {"split_by": "group", "name": "依欄位分組切分（例如同一位病人）",
     "help": "選一個欄位（例如病歷號）；同一個值的列一定分在同一份，避免同一位病人的多次就診同時出現在訓練與測試，"
             "使分數偏高。"},
    {"split_by": "column", "name": "依欄位切分（資料已標好訓練／測試）",
     "help": "選一個欄位（例如 split），每一列的值是 train（訓練）、validation（驗證）或 test（測試），"
             "照資料裡標好的分；上面的比例不適用。資料集已事先留好測試病人時使用，測試病人一定不會進訓練。"},
]

# 每個參數的白話說明與建議值；advanced = 不常調整，網頁收在「進階設定」
PARAM_HELP = {
    "backbone": ("模型的主體。預訓練網路已經用上百萬張一般照片（ImageNet）學過辨認邊緣、紋理、形狀，"
                 "再用您的影像微調，資料少時也比從頭訓練好得多。分類建議 DenseNet121（胸部 X 光等常用），"
                 "分割與偵測建議 ResNet50；EfficientNetB0 較小、較快。「簡易小模型」不預訓練，只適合確認流程。"
                 "使用預訓練網路時 Resize 建議 224×224 或 256×256（分割與偵測必須是 32 的倍數）。", False),
    "epochs": ("模型把全部訓練影像看過幾遍。太少學不會，太多可能只記住訓練資料；先用預設值試跑，再視結果調整（常見 10～50）。",
               False),
    "batch_size": ("一次交給模型幾張影像。電腦記憶體不足時調小；一般用預設值即可。", True),
    "learning_rate": ("每一步修正模型的幅度。太大學得不穩，太小學得很慢；一般用預設值即可。", True),
    "filters": ("只用於「簡易小模型」：每一層找幾種影像特徵。越大越能學複雜的影像，但需要更多資料與時間；一般用預設值。", True),
    "freeze_epochs": ("使用預訓練網路時，前幾回合先固定網路主體、只訓練最後新加的部分，之後才整個模型一起微調，"
                      "避免一開始的大誤差把預訓練學到的特徵破壞掉。一般用預設值 2；設 0 代表一開始就整個微調。", True),
    "augmentation_copies": ("每張原始影像另外產生幾份「資料增強」後的影像。資料少時可設 1～3；設 0 代表不增強。", False),
    "max_boxes": ("每張影像最多找出幾個方框。請設成一張影像中病灶可能出現的最多數量。", False),
    "score_threshold": ("模型對方框的把握（0～1）高於這個值才畫出來。調低會找到更多方框但誤報變多，調高則相反；一般用 0.3。",
                        True),
    "C": ("數值越小，模型越保守、越不容易只記住訓練資料；一般用預設值 1。", True),
    "max_iter": ("模型最多計算幾輪來找答案。訓練輸出出現「未收斂」時再調大；一般用預設值。", True),
    "n_estimators": ("用幾棵決策樹一起判斷。越多通常越穩定但訓練越久；建議 50～300。", False),
    "max_depth": ("每棵樹最多連續問幾個問題。越深越能抓細節，但容易只記住訓練資料；留白代表不限制，梯度提升建議 2～5。",
                  True),
    "min_samples_leaf": ("每個最後分組至少要有幾筆資料。調大可避免被少數特殊個案帶偏；資料多時可設 5～20。", True),
    "fit_intercept": ("一般保持勾選。只有確定所有特徵都是 0 時結果也應該是 0，才取消。", True),
    "alpha": ("數值越大，模型越保守、越不容易只記住訓練資料（Lasso 還會把沒用的特徵直接排除）。"
              "一般用預設值；Lasso 的預測都接近平均值時調小。", True),
    "epsilon": ("預測與實際的差距在這個範圍內就不計較（以目標值的標準差為單位，0.1 約是一成）；一般用預設值。", True),
    "n_neighbors": ("預測時參考幾位特徵最相近的病人。太少容易被個案帶偏，太多會變得太籠統；常見 5～15。", False),
    "distance_weighting": ("勾選時，越相近的病人影響越大；不勾選時參考的病人一樣重要。一般不勾選。", True),
    "var_smoothing": ("避免某個特徵的變化太小時算不出來的保險值；一般用預設值，不需要調整。", True),
    "hidden_units": ("神經網路的大小。越大越能學複雜的關係，但需要更多資料、也更容易只記住訓練資料；"
                     "資料只有幾百筆時建議 16～64。", False),
    "rotation_range": ("可填 0～360。每張增強影像隨機旋轉「負設定值～正設定值」之間的角度（例如 15 = 順、逆時針各最多 15 度），"
                       "模擬擺位不同；設 0 代表不旋轉，180 以上代表任何角度都可能出現，360 代表 0～360 度任意角度機會均等。"
                       "一般建議 0～15 度。", False),
    "width_shift_range": ("隨機左右移動影像的最大比例（0.1 = 寬度的 10%）；建議 0～0.1。", False),
    "height_shift_range": ("隨機上下移動影像的最大比例（0.1 = 高度的 10%）；建議 0～0.1。", False),
    "shear_range": ("隨機把影像斜向拉扯的最大角度；一般用 0，最多 10 度。", False),
    "zoom_range": ("隨機放大縮小的比例（0.1 = 90%～110%）；建議 0～0.2。", False),
    "horizontal_flip": ("隨機左右翻轉。左右對稱、左右不影響判讀的影像才勾選。", False),
    "vertical_flip": ("隨機上下翻轉。多數醫學影像不適合，一般不勾選。", False),
}

SOURCE_TYPES = {"image_classification": ("dicom",), "image_detection": ("dicom",),
                "image_segmentation": ("files", "dicom"), "tabular_classification": ("tabular",),
                "tabular_regression": ("tabular",)}


class ConfigError(Exception):
    status_code = 422


def _number(value: Any, kind: type, title: str, low, high) -> Any:
    if kind is bool:
        if not isinstance(value, bool):
            raise ConfigError(f"「{title}」必須是 true 或 false")
        return value
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ConfigError(f"「{title}」必須是數值")
    if kind is int:
        if float(value) != int(value):
            raise ConfigError(f"「{title}」必須是整數")
        value = int(value)
    else:
        value = float(value)
    if (low is not None and value < low) or (high is not None and value > high):
        raise ConfigError(f"「{title}」必須介於 {low} 與 {high} 之間")
    return value


def _choice(value: Any, title: str, choices: tuple[str, ...]) -> str:
    if not isinstance(value, str) or value not in choices:
        names = "、".join(f"{c}（{CHOICE_NAMES.get(c, c)}）" for c in choices)
        raise ConfigError(f"「{title}」必須是以下其中之一：{names}")
    return value


def _param(value: Any, kind: type, title: str, low, high) -> Any:
    """超參數的值：選項型（kind 是 str，low 是選項）或數值、是否。"""
    return _choice(value, title, low) if kind is str else _number(value, kind, title, low, high)


def _dict(value: Any, title: str) -> dict:
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ConfigError(f"「{title}」格式錯誤，必須是物件")
    return value


def normalise_augmentation(value: Any) -> dict[str, Any]:
    raw = _dict(value, "資料增強")
    unknown = sorted(set(raw) - set(AUGMENTATION))
    if unknown:
        raise ConfigError(f"不支援的資料增強設定：{'、'.join(unknown)}")
    out = {}
    for key, (title, kind, low, high) in AUGMENTATION.items():
        default = False if kind is bool else 0.0
        out[key] = _number(raw[key], kind, title, low, high) if key in raw else default
    return out


def normalise_split(value: Any) -> dict[str, float]:
    raw = _dict(value, "資料切分") or DEFAULT_SPLIT
    unknown = sorted(set(raw) - set(DEFAULT_SPLIT))
    if unknown:
        raise ConfigError(f"資料切分只能有 train、validation、test，多了：{'、'.join(unknown)}")
    out = {k: _number(raw.get(k, 0), float, f"資料切分 {k}", 0, 1) for k in DEFAULT_SPLIT}
    if out["train"] <= 0:
        raise ConfigError("訓練集比例必須大於 0")
    if abs(sum(out.values()) - 1) > 1e-6:
        raise ConfigError("訓練、驗證、測試的比例總和必須等於 1")
    return out


def _split_by(raw: dict[str, Any], kind: str | None) -> dict[str, Any]:
    """切分方式；隨機（預設）不寫進設定，舊設定正規化後不變。"""
    split_by = raw.get("split_by") or "random"
    names = [m["split_by"] for m in SPLIT_BY]
    if split_by not in names:
        raise ConfigError(f"切分方式 split_by 必須是：{'、'.join(names)}")
    group = raw.get("group_column")
    if split_by != "group" and group is not None:
        raise ConfigError("只有「依欄位分組切分」（split_by = group）需要分組欄位（group_column）")
    column = raw.get("split_column")
    if split_by != "column" and column is not None:
        raise ConfigError("只有「依欄位切分」（split_by = column）需要切分欄位（split_column）")
    if split_by == "column":
        if not isinstance(column, str) or not column.strip():
            raise ConfigError("依欄位切分必須選擇切分欄位（split_column），例如 split")
        return {"split_by": "column", "split_column": column.strip()}
    if split_by == "random":
        return {}
    if split_by == "stratified":
        if kind is not None and kind != "tabular_classification":
            raise ConfigError("依 Target 分層切分只能用在結構式分類；迴歸請改用隨機或依欄位分組切分")
        return {"split_by": "stratified"}
    if not isinstance(group, str) or not group.strip():
        raise ConfigError("依欄位分組切分必須選擇分組欄位（group_column），例如病歷號")
    return {"split_by": "group", "group_column": group.strip()}


def normalise_validation(value: Any, kind: str | None = None) -> dict[str, Any]:
    """結構式的驗證方式；沒有指定就是固定比例切分（舊設定也是）。"""
    if value is not None and not isinstance(value, dict):
        raise ConfigError("「驗證方式」格式錯誤，必須是物件")
    raw = value or {"method": "holdout"}
    unknown = sorted(set(raw) - {"method", "folds", "split_by", "group_column", "split_column"})
    if unknown:
        raise ConfigError(f"不支援的驗證方式設定：{'、'.join(unknown)}")
    method = raw.get("method", "holdout")
    split = _split_by(raw, kind)
    if method == "holdout":
        if "folds" in raw:
            raise ConfigError("固定比例切分不需要折數（folds），要用 K 折請把 method 設為 kfold")
        return {"method": "holdout", **split}
    if method == "kfold":
        title, number_kind, low, high, default = FOLDS
        return {"method": "kfold", "folds": _number(raw.get("folds", default), number_kind, title, low, high), **split}
    raise ConfigError("驗證方式 method 必須是 holdout（固定比例切分）或 kfold（K 折交叉驗證）")


def normalise_hyperparameters(value: Any, allowed: dict[str, tuple], *, fill: bool) -> dict[str, Any]:
    raw = _dict(value, "超參數")
    allowed = allowed | _FAKE_HYPER
    unknown = sorted(set(raw) - set(allowed))
    if unknown:
        raise ConfigError(f"不支援的超參數：{'、'.join(unknown)}（可用：{'、'.join(allowed)}）")
    out = {}
    for key, (title, kind, low, high, default) in allowed.items():
        if key in raw and raw[key] is not None:
            out[key] = _param(raw[key], kind, title, low, high)
        elif fill and default is not None and key not in _FAKE_HYPER:
            out[key] = default
    return out


def _labels(value: Any) -> list[str] | None:
    if value is None:
        return None
    if not isinstance(value, list) or not all(isinstance(v, str) and v.strip() for v in value):
        raise ConfigError("Label 清單必須是非空字串的清單")
    labels = [v.strip() for v in value]
    if len(set(labels)) != len(labels):
        raise ConfigError("Label 清單有重複的名稱")
    return labels


def normalise_image(value: Any, kind: str) -> dict[str, Any]:
    raw = _dict(value, "影像設定")
    unknown = sorted(set(raw) - {"resize", "labels"})
    if unknown:
        raise ConfigError(f"不支援的影像設定：{'、'.join(unknown)}")
    resize = raw.get("resize", [32, 32])
    if not isinstance(resize, (list, tuple)) or len(resize) != 2:
        raise ConfigError("Resize 必須是 [高, 寬]")
    resize = [_number(v, int, "Resize", 8, 1024) for v in resize]
    if kind == "image_segmentation" and (resize[0] % 2 or resize[1] % 2):
        raise ConfigError("影像分割的 Resize 高與寬必須是偶數")
    labels = _labels(raw.get("labels"))
    if kind == "image_segmentation" and not labels:
        raise ConfigError("影像分割必須指定前景類別名稱（image.labels，順序對應遮罩值 1、2、…）")
    if kind == "image_classification" and labels is not None and len(labels) < 2:
        raise ConfigError("影像分類至少需要 2 種 Label")
    return {"resize": resize, "labels": labels}


def check_backbone_size(kind: str, backbone: str | None, resize: list[int]) -> None:
    """預訓練骨幹對 Resize 的要求（訓練範本也會再檢查一次）。"""
    if backbone in (None, "simple"):
        return
    name = BACKBONE_NAMES.get(backbone, backbone).split("（")[0]
    if min(resize) < PRETRAINED_MIN_SIZE:
        raise ConfigError(f"使用預訓練骨幹（{name}）時，Resize 的高與寬至少要 {PRETRAINED_MIN_SIZE}，"
                          f"目前是 {resize[0]}×{resize[1]}；建議 224×224 或 256×256")
    if kind != "image_classification" and (resize[0] % PRETRAINED_STRIDE or resize[1] % PRETRAINED_STRIDE):
        raise ConfigError(f"{KIND_NAMES[kind]}使用預訓練骨幹（{name}）時，Resize 的高與寬必須是 {PRETRAINED_STRIDE} 的倍數"
                          f"（例如 224、256、512），目前是 {resize[0]}×{resize[1]}；或把骨幹網路改成「簡易小模型」")


def _selection(value: Any, title: str) -> str | list[str]:
    if value in (None, "all"):
        return "all"
    if not isinstance(value, list) or not value or not all(isinstance(v, str) and v for v in value):
        raise ConfigError(f"「{title}」必須是 \"all\" 或非空的清單")
    if len(set(value)) != len(value):
        raise ConfigError(f"「{title}」有重複的項目")
    return sorted(value)


def normalise_source(value: Any, kind: str) -> dict[str, Any]:
    raw = _dict(value, "資料來源")
    kind_of_source = raw.get("type")
    if kind_of_source not in SOURCE_TYPES[kind]:
        raise ConfigError(f"{KIND_NAMES[kind]}的資料來源 type 必須是：{'、'.join(SOURCE_TYPES[kind])}")
    if kind_of_source == "tabular":
        if isinstance(raw.get("dataset_id"), bool) or not isinstance(raw.get("dataset_id"), int):
            raise ConfigError("請指定結構式資料集（source.dataset_id）")
        return {"type": "tabular", "dataset_id": raw["dataset_id"]}
    if kind_of_source == "files":
        if raw.get("format") not in ("nifti", "itk"):
            raise ConfigError("資料來源 format 必須是 nifti 或 itk")
        return {"type": "files", "format": raw["format"], "cases": _selection(raw.get("cases"), "病例清單")}
    labels = _dict(raw.get("label_source"), "標註來源") or {"provider": "makesense"}
    provider = labels.get("provider")
    if not isinstance(provider, str) or not provider:
        raise ConfigError("請指定標註來源（label_source.provider）")
    label_source: dict[str, Any] = {"provider": provider}
    if provider == "inline":
        if labels.get("by") not in ("study", "accession", "sop"):
            raise ConfigError("inline 標註的 by 必須是 study、accession 或 sop")
        values = labels.get("values")
        if not isinstance(values, dict) or not values or not all(
                isinstance(k, str) and isinstance(v, str) and v for k, v in values.items()):
            raise ConfigError("inline 標註的 values 必須是「識別碼 → Label」的對照")
        label_source |= {"by": labels["by"], "values": dict(sorted(values.items()))}
    out = {"type": "dicom", "studies": _selection(raw.get("studies"), "研究清單"), "label_source": label_source}
    # 標註資料集：送出訓練時系統自動建版，只用該版本快照內、已確認的標註
    dataset_id = raw.get("label_dataset_id")
    if dataset_id is not None:
        if isinstance(dataset_id, bool) or not isinstance(dataset_id, int):
            raise ConfigError("標註資料集（label_dataset_id）必須是編號")
        out["label_source"] = {"provider": "annotations"}
        out["label_dataset_id"] = dataset_id
    return out


def normalise_tabular(value: Any, kind: str) -> tuple[dict[str, Any], dict[str, tuple]]:
    raw = _dict(value, "結構式設定")
    unknown = sorted(set(raw) - {"target", "features", "steps", "algorithm", "missing", "keep_target", "labels"})
    if unknown:
        raise ConfigError(f"不支援的結構式設定：{'、'.join(unknown)}")
    algorithms = ALGORITHMS[kind]
    algorithm = raw.get("algorithm") or next(iter(algorithms))
    if algorithm not in algorithms:
        raise ConfigError(f"{KIND_NAMES[kind]}可用的演算法：{'、'.join(algorithms)}")
    try:
        parsed = TargetFeatureConfig.from_dict({k: raw[k] for k in ("target", "features", "steps", "missing")
                                                if k in raw})
    except TabularError as exc:
        raise ConfigError(str(exc)) from exc
    out = {"target": parsed.target, "features": parsed.features, "steps": parsed.to_dict()["steps"],
           "algorithm": algorithm}
    if parsed.missing is not None:      # 缺值處理：impute 補值、drop 不使用；沒有＝drop（舊設定不變）
        out["missing"] = parsed.missing
    # 六-8：套用資料集設定時選了「保留 Target」，記下當時資料集的 Target；只用來比對差異，不影響訓練。
    # 與自己的 Target 相同或空白時沒有意義，不保存。
    keep = raw.get("keep_target")
    if keep is not None:
        if not isinstance(keep, str) or len(keep) > 200:
            raise ConfigError("保留 Target 的標記（keep_target）必須是 200 字以內的欄位名稱")
        if keep.strip() and keep.strip() != out["target"]:
            out["keep_target"] = keep.strip()
    labels = normalise_labels(raw.get("labels"))
    if labels:
        out["labels"] = labels
    return out, algorithms[algorithm]


LABEL_MAX = 60


def _label(value: Any, title: str) -> str:
    if not isinstance(value, str) or len(value.strip()) > LABEL_MAX:
        raise ConfigError(f"{title}必須是 {LABEL_MAX} 字以內的文字")
    return value.strip()


def normalise_labels(value: Any) -> dict[str, Any]:
    """顯示名稱（只影響畫面與說明文字，不影響訓練）：
    target   Target 的中文名稱，例如「兩年內死亡」
    classes  類別值 → 中文名稱，例如 {"1": "兩年內死亡", "0": "兩年後仍存活"}；陽性類別有名稱時機率寫成「兩年內死亡機率」
    columns  欄位 → 中文名稱，例如 {"tumor_nodul": "腫瘤數目"}；影響因素、表單、結果頁用它
    空白的項目不保存；全部空白時回傳空物件（設定裡不出現 labels，與舊設定相同）。"""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ConfigError("顯示名稱（labels）格式錯誤，必須是物件")
    unknown = sorted(set(value) - {"target", "classes", "columns"})
    if unknown:
        raise ConfigError(f"不支援的顯示名稱設定：{'、'.join(unknown)}")
    out: dict[str, Any] = {}
    if value.get("target") is not None:
        target = _label(value["target"], "Target 的顯示名稱")
        if target:
            out["target"] = target
    for key, title in (("classes", "類別的顯示名稱"), ("columns", "欄位的顯示名稱")):
        raw = value.get(key)
        if raw is None:
            continue
        if not isinstance(raw, dict) or len(raw) > 500:
            raise ConfigError(f"{title}格式錯誤，必須是「值 → 名稱」的物件（最多 500 項）")
        names = {str(k): _label(v, title) for k, v in raw.items()}
        names = {k: v for k, v in names.items() if v and k.strip()}
        if names:
            out[key] = names
    return out


def normalise(data: Any) -> dict[str, Any]:
    """回傳正規化後的設定。normalise(normalise(x)) == normalise(x)。"""
    if not isinstance(data, dict):
        raise ConfigError("訓練設定必須是物件")
    known = {"version", "kind", "source", "split", "seed", "validation", "image", "tabular", "augmentation",
             "hyperparameters", "label_dataset_id", "vram_override_mib"}
    unknown = sorted(set(data) - known)
    if unknown:
        raise ConfigError(f"不支援的設定欄位：{'、'.join(unknown)}")
    if data.get("label_dataset_id") is not None:     # 頂層的 label_dataset_id 併入 source（影像 DICOM 來源）
        source = data.get("source") if isinstance(data.get("source"), dict) else {"type": "dicom"}
        data = {**{k: v for k, v in data.items() if k != "label_dataset_id"},
                "source": {**source, "label_dataset_id": data["label_dataset_id"]}}
    if data.get("version", CONFIG_VERSION) != CONFIG_VERSION:
        raise ConfigError(f"不支援的設定版本：{data.get('version')}")
    kind = data.get("kind")
    if kind not in KINDS:
        raise ConfigError(f"訓練種類必須是：{'、'.join(KINDS)}")
    out: dict[str, Any] = {
        "version": CONFIG_VERSION, "kind": kind, "source": normalise_source(data.get("source"), kind),
        "split": normalise_split(data.get("split")),
        "seed": _number(data.get("seed", 42), int, "亂數種子", 0, 2**31 - 1),
    }
    if kind in IMAGE_KINDS:
        if data.get("tabular"):
            raise ConfigError("影像訓練不可帶結構式設定（tabular）")
        if data.get("validation") is not None:
            raise ConfigError("影像訓練目前只支援固定比例切分，不可設定驗證方式（validation）")
        out["image"] = normalise_image(data.get("image"), kind)
        out["augmentation"] = normalise_augmentation(data.get("augmentation"))
        out["hyperparameters"] = normalise_hyperparameters(data.get("hyperparameters"), HYPERPARAMETERS[kind],
                                                           fill=True)
        check_backbone_size(kind, out["hyperparameters"].get("backbone"), out["image"]["resize"])
    else:
        if data.get("image") or data.get("augmentation"):
            raise ConfigError("結構式訓練不可帶影像設定或資料增強")
        out["validation"] = normalise_validation(data.get("validation"), kind)
        out["tabular"], allowed = normalise_tabular(data.get("tabular"), kind)
        group = out["validation"].get("group_column")
        if group is not None and group == out["tabular"]["target"]:
            raise ConfigError("分組欄位不能是 Target")
        column = out["validation"].get("split_column")
        if column is not None and (column == out["tabular"]["target"] or column in out["tabular"]["features"]):
            raise ConfigError(f"切分欄位「{column}」不能同時是 Target 或特徵；請在特徵取消勾選")
        out["hyperparameters"] = normalise_hyperparameters(data.get("hyperparameters"), allowed, fill=True)
    # 管理員覆寫的 VRAM 需求（MiB，docs/specs/gpu-ticket-vram.md 9.6）；只有 Admin 能設定（service 檢查）。
    # 沒設時不出現這個鍵，既有設定正規化後不變
    if data.get("vram_override_mib") is not None:
        out["vram_override_mib"] = _number(data["vram_override_mib"], int, "VRAM 覆寫值（MiB）", 256, 1024 * 1024)
    return out


def job_config(setting: dict[str, Any], *, executor: str, label_names: list[str] | None = None) -> dict[str, Any]:
    """交給 Job 的 config.json：設定去掉資料來源（資料已凍結在資料包內），加上執行方式。"""
    config = copy.deepcopy({k: v for k, v in setting.items() if k not in ("source", "vram_override_mib")})
    config["executor"] = executor
    if "image" in config and not config["image"].get("labels") and label_names:
        config["image"]["labels"] = list(label_names)
    return config


def _describe(params: dict[str, tuple]) -> list[dict]:
    out = []
    for k, v in params.items():
        entry = {"name": k, "title": v[0], "type": v[1].__name__, "minimum": v[2], "maximum": v[3],
                 "default": v[4] if len(v) > 4 else (False if v[1] is bool else 0),
                 "help": PARAM_HELP[k][0], "advanced": PARAM_HELP[k][1]}
        if v[1] is str:     # 選項型：網頁顯示成下拉選單
            entry |= {"type": "choice", "minimum": None, "maximum": None,
                      "choices": [{"value": c, "title": CHOICE_NAMES.get(c, c)} for c in v[2]]}
        out.append(entry)
    return out


def catalogue() -> dict[str, Any]:
    kinds = []
    for kind in KINDS:
        entry = {"kind": kind, "name": KIND_NAMES[kind], "model_format": MODEL_FORMAT[kind],
                 "source_types": list(SOURCE_TYPES[kind])}
        if kind in IMAGE_KINDS:
            entry["hyperparameters"] = _describe(HYPERPARAMETERS[kind])
        else:
            entry["algorithms"] = [{"name": name, "hyperparameters": _describe(params)}
                                   for name, params in ALGORITHMS[kind].items()]
            entry["validation_methods"] = copy.deepcopy(VALIDATION_METHODS)
            entry["split_by"] = [{k: v for k, v in m.items() if k != "kinds"} for m in SPLIT_BY
                                 if kind in m.get("kinds", [kind])]
        kinds.append(entry)
    return {"kinds": kinds, "augmentation": _describe(AUGMENTATION), "default_split": DEFAULT_SPLIT,
            "executors": list(EXECUTORS)}
