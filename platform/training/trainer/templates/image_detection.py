"""物件偵測範本（Keras → model.h5）。

模型（超參數 backbone）：
  resnet50（預設）、densenet121、efficientnetb0
      CenterNet 形式：ImageNet 預訓練的骨幹（keras.applications）→ U-Net 解碼器放大到 stride 4 →
      三個輸出（每一格 = 影像上 4×4 像素）：
        heatmap  (高/4, 寬/4, 類別數)  該格是某類物件中心的機率（sigmoid）
        size     (高/4, 寬/4, 2)       方框的寬、高，以影像寬、高正規化到 0～1（sigmoid）
        offset   (高/4, 寬/4, 2)       物件中心在格子內的位置（0～1）
      損失：heatmap 用 Keras 內建的 BinaryFocalCrossentropy（目標是以物件中心為頂點的高斯分布），
      size 與 offset 用 MeanAbsoluteError、只在物件中心那一格計算（以 sample_weight 指定）。
      前 freeze_epochs 回合凍結骨幹，之後解凍微調（BatchNorm 維持凍結）。Resize 高、寬必須是 32 的倍數。
      解碼（numpy，見 imagekit.decode_detections）：heatmap 取 3×3 區域的最大值 → 分數由高到低取 max_boxes 個、
      分數 ≥ score_threshold → 方框 [x, y, 寬, 高] =（中心 −寬高/2，寬高），中心 =（格子 + offset）× 4。
  simple
      極小的示範模型（不使用預訓練；舊設定沒有 backbone 時也是這個）：每張影像固定預測 max_boxes 個位置，
      每個位置輸出 box (max_boxes, 4)（[x, y, 寬, 高]，正規化到 0～1）與 label (max_boxes, 類別數 + 1) 的機率
      （類別 0 表示沒有物件）。標註的方框依面積由大到小填入各位置。

輸入：Resize 後正規化到 0～1 的單通道影像 (高, 寬, 1)。
載入（平台外）：keras.models.load_model("model.h5", compile=False)

設定（config.json）：
  image.resize         [高, 寬]
  image.labels         要納入的 Label（順序即類別編號）
  augmentation         6 項；方框與影像套用同一個變換
  hyperparameters      backbone、epochs、batch_size、learning_rate、freeze_epochs、max_boxes、score_threshold、
                       filters（只用於 simple）、augmentation_copies
  split、seed          以研究為單位切分

指標：預訓練骨幹 map50（IoU ≥ 0.5 的各類別平均精確度）、mean_iou、precision、recall；simple 是 mean_iou、
label_accuracy。
"""
from pathlib import Path

import numpy as np

import imagekit
import runtime

DECODER_FILTERS = (256, 128, 64)    # stride 32 → 16 → 8 → 4
HEAD_FILTERS = 64
# 損失的權重：size 是 0～1 的小數，誤差小，放大到與 heatmap 相近
LOSS_WEIGHTS = {"heatmap": 1.0, "size": 5.0, "offset": 1.0}


def build(keras, size, classes: int, slots: int, filters: int, learning_rate: float):
    """simple：固定 max_boxes 個位置的示範模型。"""
    layers = keras.layers
    inputs = keras.Input(shape=(size[0], size[1], 1), name="image")
    x = layers.Conv2D(filters, 3, padding="same", activation="relu")(inputs)
    x = layers.MaxPooling2D()(x)
    x = layers.Conv2D(filters * 2, 3, padding="same", activation="relu")(x)
    x = layers.GlobalAveragePooling2D()(x)
    box = layers.Reshape((slots, 4), name="box")(layers.Dense(slots * 4, activation="sigmoid")(x))
    label = layers.Softmax(name="label")(layers.Reshape((slots, classes))(layers.Dense(slots * classes)(x)))
    model = keras.Model(inputs, {"box": box, "label": label}, name="image_detection")
    model.compile(optimizer=keras.optimizers.Adam(learning_rate),
                  # 用損失物件而不是字串 "mse"：Keras 3 從 H5 還原字串 "mse" 會失敗，平台外就載不回來
                  loss={"box": keras.losses.MeanSquaredError(),
                        "label": keras.losses.SparseCategoricalCrossentropy()})
    return model


def build_pretrained(keras, size, classes: int, backbone: str):
    """CenterNet：預訓練骨幹 → U-Net 解碼器（stride 4）→ heatmap、size、offset。回傳 (模型, 骨幹, 權重來源)。"""
    layers = keras.layers
    inputs = keras.Input(shape=(size[0], size[1], 1), name="image")
    encoder, source = imagekit.backbone(keras, backbone, size, features=True)
    skips = encoder(imagekit.image_to_rgb(keras, inputs, backbone))
    x = imagekit.unet_decoder(keras, list(skips), DECODER_FILTERS)

    def head(name: str, units: int, activation: str, bias=None):
        h = layers.Conv2D(HEAD_FILTERS, 3, padding="same", activation="relu", name=f"{name}_conv")(x)
        return layers.Conv2D(units, 1, activation=activation, name=name,
                             bias_initializer=bias or "zeros")(h)

    # heatmap 的偏差從 −2.19 開始（一開始每格的機率約 0.1），訓練初期比較穩定
    outputs = {"heatmap": head("heatmap", classes, "sigmoid", keras.initializers.Constant(-2.19)),
               "size": head("size", 2, "sigmoid"),      # 0～1（以影像寬高正規化），不會是負的
               "offset": head("offset", 2, "sigmoid")}
    return keras.Model(inputs, outputs, name="image_detection"), encoder, source


def targets(part: list[dict], labels: list[str], slots: int, size) -> tuple[np.ndarray, np.ndarray]:
    """simple 的目標：固定 slots 個位置。"""
    boxes = np.zeros((len(part), slots, 4), dtype="float32")
    classes = np.zeros((len(part), slots), dtype="int32")
    for i, sample in enumerate(part):
        wanted = [b for b in sample.get("boxes") or [] if b["label"] in labels]
        wanted.sort(key=lambda b: (-b["bbox"][2] * b["bbox"][3], b["bbox"][0], b["bbox"][1]))
        for k, b in enumerate(wanted[:slots]):
            x, y, w, h = b["bbox"]
            boxes[i, k] = [x / size[1], y / size[0], w / size[1], h / size[0]]
            classes[i, k] = labels.index(b["label"]) + 1
    return boxes, classes


def iou(a: np.ndarray, b: np.ndarray) -> float:
    return imagekit.box_iou(a, b)


def _simple_metrics(model, part, labels, slots, size) -> dict:
    out = model.predict(imagekit.stack(part), verbose=0)
    box_t, label_t = targets(part, labels, slots, size)
    present = label_t > 0
    ious = [iou(out["box"][i, k], box_t[i, k]) for i, k in zip(*np.nonzero(present))]
    return {"mean_iou": float(np.mean(ious)) if ious else None,
            "label_accuracy": float((out["label"].argmax(axis=-1) == label_t).mean())}


def _centernet_metrics(model, part, labels, size, max_boxes: int, threshold: float) -> dict:
    out = model.predict(imagekit.stack(part), verbose=0)
    predicted = [imagekit.decode_detections(out["heatmap"][i], out["size"][i], out["offset"][i], size,
                                            max_boxes=max_boxes, threshold=threshold) for i in range(len(part))]
    truth = [[{"class": labels.index(b["label"]), "bbox": b["bbox"]} for b in s.get("boxes") or []
              if b["label"] in labels] for s in part]
    return imagekit.detection_metrics(predicted, truth, len(labels))


def train(config: dict, data_dir: Path, out_dir: Path) -> dict:
    manifest = imagekit.apply_labels(runtime.load_manifest(data_dir), config)
    size, augmentation = imagekit.image_config(config)
    labels = list((config.get("image") or {}).get("labels") or manifest.get("label_names") or [])
    if not labels:
        raise ValueError("物件偵測至少需要 1 種 Label")
    # 舊設定沒有 backbone：沿用原本的 simple，重跑結果才會相同
    hp = imagekit.hyper(config, backbone=imagekit.SIMPLE, epochs=40, batch_size=8, learning_rate=0.0001,
                        freeze_epochs=2, filters=8, max_boxes=5, score_threshold=0.3, augmentation_copies=1)
    backbone = str(hp["backbone"])
    imagekit.check_backbone(backbone, size, multiple=True)
    slots, threshold = int(hp["max_boxes"]), float(hp["score_threshold"])
    samples = imagekit.load_samples(data_dir, manifest, size, want_boxes=True)
    parts, splits = imagekit.split_samples(samples, config)
    training = imagekit.augment_training_set(parts["train"], augmentation, int(config["seed"]),
                                             int(hp["augmentation_copies"]))

    keras = imagekit.keras_setup(int(config["seed"]))
    source, card = None, {"max_boxes": slots}
    if backbone == imagekit.SIMPLE:
        model = build(keras, size, len(labels) + 1, slots, int(hp["filters"]), float(hp["learning_rate"]))
        box_t, label_t = targets(training, labels, slots, size)
        model.fit(imagekit.stack(training), {"box": box_t, "label": label_t}, epochs=int(hp["epochs"]),
                  batch_size=int(hp["batch_size"]), shuffle=True, verbose=2)
    else:
        model, encoder, source = build_pretrained(keras, size, len(labels), backbone)
        t = imagekit.detection_targets([s.get("boxes") or [] for s in training], labels, size)
        imagekit.fit_pretrained(
            keras, model, encoder, hp=hp, x=imagekit.stack(training),
            y={"heatmap": t["heatmap"], "size": t["size"], "offset": t["offset"]},
            sample_weight={"heatmap": t["heatmap_weight"], "size": t["box_weight"], "offset": t["box_weight"]},
            compile_args={"loss": {"heatmap": keras.losses.BinaryFocalCrossentropy(gamma=2.0),
                                   "size": keras.losses.MeanAbsoluteError(),
                                   "offset": keras.losses.MeanAbsoluteError()},
                          "loss_weights": LOSS_WEIGHTS})
        card["detection"] = {"decoder": "centernet", "stride": imagekit.DETECTION_STRIDE,
                             "score_threshold": threshold, "outputs": ["heatmap", "size", "offset"]}

    metrics = {"samples": {name: len(part) for name, part in parts.items()}, "training_samples": len(training)}
    for name, part in parts.items():
        if part:
            metrics[name] = (_simple_metrics(model, part, labels, slots, size) if backbone == imagekit.SIMPLE else
                             _centernet_metrics(model, part, labels, size, slots, threshold))
    imagekit.save_h5(model, out_dir, include_optimizer=backbone == imagekit.SIMPLE)
    return runtime.finish(out_dir, config=config, manifest=manifest, model_file="model.h5", model_format="h5",
                          metrics=metrics, splits=splits, libraries=imagekit.LIBRARIES,
                          card={**imagekit.device_info(), "label_names": labels, **card,
                                "model": imagekit.backbone_card(backbone, source),
                                "input": {"resize": list(size), "normalise": "minmax"},
                                "augmentation": augmentation, "hyperparameters": hp})


if __name__ == "__main__":
    raise SystemExit(runtime.main(train))
