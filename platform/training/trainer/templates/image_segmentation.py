"""影像分割範本（Keras → model.h5）。輸出每個像素的類別，0 是背景。

模型（超參數 backbone）：
  resnet50（預設）、densenet121、efficientnetb0
                       U-Net：ImageNet 預訓練的骨幹（keras.applications）當編碼器，取 stride 2、4、8、16、32 的特徵，
                       解碼器每層放大 2 倍（最近鄰）再接上同大小的骨幹特徵，最後放大回原尺寸、每個像素 softmax。
                       前 freeze_epochs 回合凍結骨幹，之後解凍微調（BatchNorm 維持凍結）。
                       Resize 高、寬必須是 32 的倍數，建議 256×256。
  simple               極小的兩層 U 形網路（不使用預訓練，快速測試用；舊設定沒有 backbone 時也是這個）

輸入：Resize 後正規化到 0～1 的單通道影像 (高, 寬, 1)；輸出 mask (高, 寬, 類別數 + 1) 的機率。
載入（平台外）：keras.models.load_model("model.h5", compile=False)

設定（config.json）：
  image.resize         [高, 寬]（simple 需為偶數；預訓練骨幹需為 32 的倍數）
  image.labels         前景類別名稱（順序對應遮罩值 1、2、…）
  augmentation         6 項；遮罩與影像套用同一個變換
  hyperparameters      backbone、epochs、batch_size、learning_rate、freeze_epochs、filters（只用於 simple）、
                       augmentation_copies
  split、seed          以病例為單位切分

charts.json：segmentation_examples：測試集（沒有就驗證集）中醫師標註有前景的切片，最多 4 張，
             每張附原圖、原圖＋醫師標註、原圖＋模型預測三張 PNG（base64）與該切片 Dice，給結果頁並排比較。
"""
import base64
import io
from pathlib import Path

import numpy as np

import imagekit
import runtime

DECODER_FILTERS = (256, 128, 64, 32)


def build(keras, size, classes: int, filters: int, learning_rate: float):
    """simple：極小的兩層 U 形網路。"""
    layers = keras.layers
    inputs = keras.Input(shape=(size[0], size[1], 1), name="image")
    down = layers.Conv2D(filters, 3, padding="same", activation="relu")(inputs)
    middle = layers.Conv2D(filters * 2, 3, padding="same", activation="relu")(layers.MaxPooling2D()(down))
    up = layers.Concatenate()([layers.UpSampling2D()(middle), down])
    up = layers.Conv2D(filters, 3, padding="same", activation="relu")(up)
    outputs = layers.Conv2D(classes, 1, activation="softmax", name="mask")(up)
    model = keras.Model(inputs, outputs, name="image_segmentation")
    model.compile(optimizer=keras.optimizers.Adam(learning_rate), loss="sparse_categorical_crossentropy",
                  metrics=["accuracy"])
    return model


def build_pretrained(keras, size, classes: int, backbone: str):
    """U-Net：預訓練骨幹當編碼器。回傳 (模型, 骨幹, 權重來源)。"""
    layers = keras.layers
    inputs = keras.Input(shape=(size[0], size[1], 1), name="image")
    encoder, source = imagekit.backbone(keras, backbone, size, features=True)
    skips = encoder(imagekit.image_to_rgb(keras, inputs, backbone))
    x = imagekit.unet_decoder(keras, list(skips), DECODER_FILTERS)          # stride 2
    x = layers.UpSampling2D(2, interpolation="nearest", name="decoder5_up")(x)
    x = imagekit.conv_block(keras, x, 16, "decoder5")                        # 原尺寸
    outputs = layers.Conv2D(classes, 1, activation="softmax", name="mask")(x)
    return keras.Model(inputs, outputs, name="image_segmentation"), encoder, source


def dice(predicted: np.ndarray, truth: np.ndarray, classes: int) -> float | None:
    scores = []
    for c in range(1, classes):
        p, t = predicted == c, truth == c
        if p.sum() + t.sum():
            scores.append(2 * (p & t).sum() / (p.sum() + t.sum()))
    return float(np.mean(scores)) if scores else None


EXAMPLE_LIMIT = 4
EXAMPLE_SIZE = 256
# 疊色（RGB）：類別 1、2、… 依序取用；與工作台常用的紅、綠、藍、黃相近
PALETTE = ((230, 57, 70), (46, 196, 182), (69, 123, 230), (244, 196, 48), (155, 93, 229), (255, 133, 27))
ALPHA = 0.45


def _png(rgb: np.ndarray) -> str:
    from PIL import Image

    image = Image.fromarray(rgb.astype("uint8"), "RGB")
    if max(image.size) > EXAMPLE_SIZE:
        image.thumbnail((EXAMPLE_SIZE, EXAMPLE_SIZE), Image.NEAREST)
    buffer = io.BytesIO()
    image.save(buffer, format="PNG", optimize=True)
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def _gray(image: np.ndarray) -> np.ndarray:
    """正規化後的影像（0～1，可能帶通道維度）→ (高, 寬, 3) 的 0～255。"""
    plane = np.asarray(image, dtype="float32")
    if plane.ndim == 3:
        plane = plane[..., 0]
    lo, hi = float(plane.min()), float(plane.max())
    plane = (plane - lo) / (hi - lo) if hi > lo else np.zeros_like(plane)
    return np.repeat((plane * 255)[..., None], 3, axis=2)


def _overlay(base: np.ndarray, mask: np.ndarray) -> np.ndarray:
    out = base.copy()
    for c in range(1, int(mask.max()) + 1):
        where = mask == c
        if where.any():
            color = np.array(PALETTE[(c - 1) % len(PALETTE)], dtype="float32")
            out[where] = out[where] * (1 - ALPHA) + color * ALPHA
    return out


def segmentation_examples(part: list[dict], predicted: np.ndarray, truth: np.ndarray, classes: int,
                          limit: int = EXAMPLE_LIMIT) -> list[dict]:
    """挑醫師標註有前景的切片（盡量每位病人一張，前景面積大的優先），產生並排比較用的三張圖。"""
    candidates = [i for i in range(len(part)) if (truth[i] > 0).any()]
    candidates.sort(key=lambda i: -int((truth[i] > 0).sum()))
    chosen: list[int] = []
    for i in candidates:                       # 先每個病例一張
        if len(chosen) < limit and part[i]["group"] not in {part[j]["group"] for j in chosen}:
            chosen.append(i)
    for i in candidates:                       # 病例不夠再補
        if len(chosen) < limit and i not in chosen:
            chosen.append(i)
    out = []
    for i in chosen:
        base = _gray(part[i]["image"])
        out.append({"id": str(part[i]["id"]), "group": str(part[i]["group"]),
                    "dice": dice(predicted[i], truth[i], classes),
                    "image": _png(base), "truth": _png(_overlay(base, truth[i])),
                    "predicted": _png(_overlay(base, predicted[i]))})
    return out


def train(config: dict, data_dir: Path, out_dir: Path) -> dict:
    manifest = imagekit.apply_labels(runtime.load_manifest(data_dir), config)
    size, augmentation = imagekit.image_config(config)
    if size[0] % 2 or size[1] % 2:
        raise ValueError("影像分割的 Resize 高與寬必須是偶數")
    labels = list((config.get("image") or {}).get("labels") or manifest.get("label_names") or [])
    if not labels:
        raise ValueError("影像分割至少需要 1 種前景類別")
    # 舊設定沒有 backbone：沿用原本的 simple，重跑結果才會相同
    hp = imagekit.hyper(config, backbone=imagekit.SIMPLE, epochs=30, batch_size=8, learning_rate=0.0001,
                        freeze_epochs=2, filters=8, augmentation_copies=1)
    backbone = str(hp["backbone"])
    imagekit.check_backbone(backbone, size, multiple=True)
    classes = len(labels) + 1
    samples = imagekit.load_samples(data_dir, manifest, size, want_mask=True)
    for s in samples:
        s["mask"] = np.where(s["mask"] < classes, s["mask"], 0).astype("int32")  # 未選的類別視為背景
    parts, splits = imagekit.split_samples(samples, config)
    training = imagekit.augment_training_set(parts["train"], augmentation, int(config["seed"]),
                                             int(hp["augmentation_copies"]))

    keras = imagekit.keras_setup(int(config["seed"]))
    masks = lambda part: np.stack([s["mask"] for s in part]).astype("int32")  # noqa: E731
    source = None
    if backbone == imagekit.SIMPLE:
        model = build(keras, size, classes, int(hp["filters"]), float(hp["learning_rate"]))
        model.fit(imagekit.stack(training), masks(training), epochs=int(hp["epochs"]),
                  batch_size=int(hp["batch_size"]), shuffle=True, verbose=2)
    else:
        model, encoder, source = build_pretrained(keras, size, classes, backbone)
        imagekit.fit_pretrained(keras, model, encoder, hp=hp, x=imagekit.stack(training), y=masks(training),
                                compile_args={"loss": keras.losses.SparseCategoricalCrossentropy(),
                                              "metrics": ["accuracy"]})

    metrics = {"samples": {name: len(part) for name, part in parts.items()}, "training_samples": len(training)}
    outputs = {}
    for name, part in parts.items():
        if part:
            predicted = model.predict(imagekit.stack(part), verbose=0).argmax(axis=-1)
            truth = masks(part)
            outputs[name] = (predicted, truth)
            metrics[name] = {"pixel_accuracy": float((predicted == truth).mean()),
                             "dice": dice(predicted, truth, classes)}
    # 並排比較圖：測試集有資料用測試集，否則驗證集（訓練集看過答案，不拿來比）
    subset = next((name for name in ("test", "validation") if name in outputs), None)
    if subset is not None:
        runtime.write_json(Path(out_dir) / "charts.json", {
            "version": 1, "kind": config["kind"], "subset": subset, "rows": len(parts[subset]),
            "labels": labels, "colors": ["#%02x%02x%02x" % PALETTE[i % len(PALETTE)] for i in range(len(labels))],
            "segmentation_examples": segmentation_examples(parts[subset], *outputs[subset], classes)})
    imagekit.save_h5(model, out_dir, include_optimizer=backbone == imagekit.SIMPLE)
    return runtime.finish(out_dir, config=config, manifest=manifest, model_file="model.h5", model_format="h5",
                          metrics=metrics, splits=splits, libraries=imagekit.LIBRARIES,
                          card={**imagekit.device_info(), "label_names": labels,
                                "model": imagekit.backbone_card(backbone, source),
                                "input": {"resize": list(size), "normalise": "minmax"},
                                "augmentation": augmentation, "hyperparameters": hp})


if __name__ == "__main__":
    raise SystemExit(runtime.main(train))
