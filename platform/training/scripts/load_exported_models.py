"""TC-B05-06：在平台外用 Python 載入匯出的模型並預測。

只 import scikit-learn、pandas、numpy、keras；不 import 任何平台程式（trainer、tabular、範本）。
物件偵測（預訓練骨幹）的模型輸出 heatmap、size、offset 三張圖，解碼成方框的方法見 centernet_boxes。

    python load_exported_models.py model_a.pkl model_b.pkl model_c.h5 model_d.h5

每個檔案印一行 JSON：檔名、格式、輸入、預測的形狀。任一檔失敗時以 1 結束。
"""
import json
import os
import pickle
import sys

PLATFORM_MODULES = ("trainer", "tabular", "runtime", "imagekit", "tabularkit", "app")


def load_pkl(path: str) -> dict:
    import pandas as pd

    with open(path, "rb") as fh:
        model = pickle.load(fh)
    names = list(model.feature_names_in_)
    rows = pd.DataFrame([[0.0] * len(names), [1.0] * len(names), [-1.0] * len(names)], columns=names)
    predictions = model.predict(rows)
    return {"model": type(model).__name__, "features": names, "predictions": [str(p) for p in predictions]}


def centernet_boxes(heatmap, size, offset, image_size, max_boxes=5, threshold=0.3, stride=4) -> list[dict]:
    """物件偵測（預訓練骨幹，CenterNet）的解碼，只用 numpy：heatmap 取 3×3 區域的最大值 → 分數由高到低取
    max_boxes 個、分數 ≥ threshold → 方框 [x, y, 寬, 高]（像素），中心 =（格子 + offset）× stride，寬高 = size × 影像寬高。"""
    import numpy as np

    h, w, classes = heatmap.shape
    padded = np.pad(heatmap, ((1, 1), (1, 1), (0, 0)), constant_values=-np.inf)
    peak = np.max(np.stack([padded[dy:dy + h, dx:dx + w] for dy in range(3) for dx in range(3)]), axis=0)
    flat = np.where(heatmap >= peak, heatmap, 0.0).reshape(-1)
    boxes = []
    for index in np.argsort(-flat, kind="stable")[:max_boxes]:
        if flat[index] < threshold:
            break
        cell, k = divmod(int(index), classes)
        row, col = divmod(cell, w)
        bw, bh = (float(np.clip(size[row, col, i], 0, 1)) * image_size[1 - i] for i in (0, 1))
        cx, cy = (col + float(offset[row, col, 0])) * stride, (row + float(offset[row, col, 1])) * stride
        boxes.append({"class": k, "score": round(float(flat[index]), 4),
                      "bbox": [round(v, 2) for v in (cx - bw / 2, cy - bh / 2, bw, bh)]})
    return boxes


def load_h5(path: str) -> dict:
    os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "3")
    import keras
    import numpy as np

    model = keras.models.load_model(path, compile=False)
    shape = [1 if d is None else d for d in model.input_shape]
    shape[0] = 2
    out = model.predict(np.random.RandomState(0).rand(*shape).astype("float32"), verbose=0)
    shapes = {k: list(v.shape) for k, v in out.items()} if isinstance(out, dict) else list(out.shape)
    info = {"model": model.name, "input": list(model.input_shape), "outputs": shapes}
    if isinstance(out, dict) and "heatmap" in out:
        # 隨機輸入通常沒有方框；門檻設 0 只為了示範解碼
        info["boxes"] = centernet_boxes(out["heatmap"][0], out["size"][0], out["offset"][0], shape[1:3],
                                        max_boxes=3, threshold=0.0)
    return info


def main(paths: list[str]) -> int:
    failed = 0
    for path in paths:
        try:
            info = load_pkl(path) if path.endswith(".pkl") else load_h5(path)
            print(json.dumps({"file": os.path.basename(path), "ok": True, **info}, ensure_ascii=False))
        except Exception as exc:  # noqa: BLE001
            failed += 1
            print(json.dumps({"file": os.path.basename(path), "ok": False, "error": f"{type(exc).__name__}: {exc}"},
                             ensure_ascii=False))
    leaked = sorted({m.split(".")[0] for m in sys.modules} & set(PLATFORM_MODULES))
    print(json.dumps({"platform_modules_imported": leaked}))
    return 1 if failed or leaked else 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
