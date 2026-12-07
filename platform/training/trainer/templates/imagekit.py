"""影像訓練範本共用：讀影像與標註、Resize、6 項資料增強、固定 Keras 的亂數與執行緒。

這個檔案會跟著「匯出原始碼」一起帶走。支援的檔案格式：
  影像  dicom、nifti、itk（.mha）、png、npy
  遮罩  nifti、itk、png、npy（整數類別，0 是背景）
"""
from __future__ import annotations

import gzip
import io
import os
import tempfile
from pathlib import Path
from typing import Any

import numpy as np
from scipy import ndimage

import runtime

AUGMENTATION_KEYS = ("rotation_range", "width_shift_range", "height_shift_range", "shear_range", "zoom_range",
                     "horizontal_flip", "vertical_flip")
LIBRARIES = ["tensorflow-cpu", "tensorflow", "torch", "keras", "numpy", "h5py"]
BACKENDS = ("tensorflow", "torch")


# --------------------------------------------------------------------------- 讀檔

DICOM_FIELDS = (("accession_number", "AccessionNumber"), ("patient_id", "PatientID"), ("study_date", "StudyDate"),
                ("modality", "Modality"), ("series_description", "SeriesDescription"),
                ("instance_number", "InstanceNumber"))


def dicom_header(data: bytes) -> dict[str, str]:
    """DICOM 檔頭的識別欄位（只讀檔頭、不讀像素）；不是 DICOM 或讀不到就回空字典。

    推論結果用這些欄位分辨影像，多張同檔名（例如都叫 IM0001.dcm）也分得出來。
    """
    try:
        import pydicom

        ds = pydicom.dcmread(io.BytesIO(data), stop_before_pixels=True, force=True)
    except Exception:  # noqa: BLE001
        return {}
    out = {}
    for key, tag in DICOM_FIELDS:
        value = getattr(ds, tag, None)
        if value is not None and str(value).strip():
            out[key] = str(value).strip()
    return out


def read_slices(data: bytes, fmt: str) -> list[np.ndarray]:
    """回傳一或多張 2D 陣列（立體影像沿切片方向展開）。"""
    fmt = fmt.lower()
    if fmt == "dicom":
        import pydicom

        ds = pydicom.dcmread(io.BytesIO(data))
        pixels = ds.pixel_array.astype("float32")
        pixels = pixels * float(getattr(ds, "RescaleSlope", 1) or 1) + float(getattr(ds, "RescaleIntercept", 0) or 0)
        return [pixels] if pixels.ndim == 2 else list(pixels)
    if fmt == "nifti":
        import nibabel as nib

        if data[:2] == b"\x1f\x8b":
            data = gzip.decompress(data)
        volume = np.asarray(nib.Nifti1Image.from_bytes(data).dataobj)
        return [volume] if volume.ndim == 2 else [volume[..., i] for i in range(volume.shape[-1])]
    if fmt == "itk":
        import SimpleITK as sitk

        with tempfile.NamedTemporaryFile(suffix=".mha") as tmp:
            tmp.write(data)
            tmp.flush()
            volume = sitk.GetArrayFromImage(sitk.ReadImage(tmp.name))
        return [volume] if volume.ndim == 2 else list(volume)
    if fmt == "png":
        from PIL import Image

        return [np.asarray(Image.open(io.BytesIO(data)).convert("F"))]
    if fmt == "npy":
        array = np.load(io.BytesIO(data), allow_pickle=False)
        return [array] if array.ndim == 2 else list(array)
    raise ValueError(f"不支援的影像格式：{fmt}")


def read_ref(data_dir: Path, ref: dict[str, Any]) -> list[np.ndarray]:
    return read_slices(runtime.blob_path(data_dir, ref).read_bytes(), ref["format"])


# --------------------------------------------------------------------------- Resize 與正規化

def resize(image: np.ndarray, size: tuple[int, int], *, order: int = 1) -> np.ndarray:
    """縮放到 (高, 寬)。影像用雙線性（order=1），遮罩用最近鄰（order=0）以保留類別值。"""
    height, width = int(size[0]), int(size[1])
    if image.shape == (height, width):
        return image
    zoom = (height / image.shape[0], width / image.shape[1])
    out = ndimage.zoom(image, zoom, order=order, mode="nearest", grid_mode=True)
    if out.shape != (height, width):  # 四捨五入造成的 1 像素誤差
        fixed = np.zeros((height, width), dtype=out.dtype)
        h, w = min(height, out.shape[0]), min(width, out.shape[1])
        fixed[:h, :w] = out[:h, :w]
        out = fixed
    return out


def normalise(image: np.ndarray) -> np.ndarray:
    image = image.astype("float32")
    low, high = float(image.min()), float(image.max())
    return (image - low) / (high - low) if high > low else np.zeros_like(image)


def prepare_image(image: np.ndarray, size: tuple[int, int]) -> np.ndarray:
    return normalise(resize(np.asarray(image, dtype="float32"), size))


def scale_boxes(boxes: list[dict], original: tuple[int, int], size: tuple[int, int]) -> list[dict]:
    """方框 [x, y, 寬, 高]（像素）換算到 Resize 後的座標。"""
    fy, fx = size[0] / original[0], size[1] / original[1]
    return [{**b, "bbox": [b["bbox"][0] * fx, b["bbox"][1] * fy, b["bbox"][2] * fx, b["bbox"][3] * fy]}
            for b in boxes]


# --------------------------------------------------------------------------- 資料增強

def normalise_augmentation(config: dict | None) -> dict[str, Any]:
    config = config or {}
    return {
        "rotation_range": float(config.get("rotation_range", 0)),
        "width_shift_range": float(config.get("width_shift_range", 0)),
        "height_shift_range": float(config.get("height_shift_range", 0)),
        "shear_range": float(config.get("shear_range", 0)),
        "zoom_range": float(config.get("zoom_range", 0)),
        "horizontal_flip": bool(config.get("horizontal_flip", False)),
        "vertical_flip": bool(config.get("vertical_flip", False)),
    }


def augmentation_enabled(config: dict[str, Any]) -> bool:
    return any(bool(config[k]) for k in AUGMENTATION_KEYS)


def _translate(dy: float, dx: float) -> np.ndarray:
    return np.array([[1, 0, dy], [0, 1, dx], [0, 0, 1]], dtype="float64")


def draw(config: dict[str, Any], rng: np.random.RandomState) -> dict[str, Any]:
    """依設定的範圍抽一組增強參數。抽取順序固定，所以同一個種子得到同一組參數。"""
    return {
        "rotation": rng.uniform(-config["rotation_range"], config["rotation_range"]),
        "shift_x": rng.uniform(-config["width_shift_range"], config["width_shift_range"]),
        "shift_y": rng.uniform(-config["height_shift_range"], config["height_shift_range"]),
        "shear": rng.uniform(-config["shear_range"], config["shear_range"]),
        "zoom": rng.uniform(1 - config["zoom_range"], 1 + config["zoom_range"]),
        "flip_h": bool(config["horizontal_flip"] and rng.rand() < 0.5),
        "flip_v": bool(config["vertical_flip"] and rng.rand() < 0.5),
    }


def forward_matrix(shape: tuple[int, int], p: dict[str, Any]) -> np.ndarray:
    """輸入座標（列, 行）→ 輸出座標的仿射矩陣：以影像中心旋轉、Shear、Zoom、翻轉，再位移。"""
    h, w = shape
    theta, shear = np.deg2rad(p["rotation"]), np.deg2rad(p["shear"])
    rotate = np.array([[np.cos(theta), -np.sin(theta), 0], [np.sin(theta), np.cos(theta), 0], [0, 0, 1]])
    shear_m = np.array([[1, 0, 0], [np.tan(shear), 1, 0], [0, 0, 1]])
    zoom = np.diag([p["zoom"], p["zoom"], 1.0])
    flip = np.diag([-1.0 if p["flip_v"] else 1.0, -1.0 if p["flip_h"] else 1.0, 1.0])
    centre = _translate(-(h - 1) / 2, -(w - 1) / 2)
    back = _translate((h - 1) / 2 + p["shift_y"] * h, (w - 1) / 2 + p["shift_x"] * w)
    return back @ flip @ zoom @ shear_m @ rotate @ centre


def warp(image: np.ndarray, matrix: np.ndarray, *, order: int, mode: str = "nearest") -> np.ndarray:
    inverse = np.linalg.inv(matrix)
    return ndimage.affine_transform(image, inverse[:2, :2], offset=inverse[:2, 2], order=order, mode=mode,
                                    cval=0, output=image.dtype)


def warp_boxes(boxes: list[dict], matrix: np.ndarray, shape: tuple[int, int]) -> list[dict]:
    """方框四個角各自變換後取外接矩形，再裁到影像範圍內；面積不到 1 像素的丟掉。"""
    h, w = shape
    out = []
    for box in boxes:
        x, y, bw, bh = box["bbox"]
        corners = np.array([[y, x, 1], [y, x + bw, 1], [y + bh, x, 1], [y + bh, x + bw, 1]], dtype="float64").T
        rows, cols, _ = matrix @ corners
        x0, x1 = float(np.clip(cols.min(), 0, w)), float(np.clip(cols.max(), 0, w))
        y0, y1 = float(np.clip(rows.min(), 0, h)), float(np.clip(rows.max(), 0, h))
        if (x1 - x0) * (y1 - y0) >= 1:
            out.append({**box, "bbox": [x0, y0, x1 - x0, y1 - y0]})
    return out


def augment(image: np.ndarray, params: dict[str, Any], *, mask: np.ndarray | None = None,
            boxes: list[dict] | None = None):
    """影像、遮罩、方框用同一個變換。"""
    matrix = forward_matrix(image.shape, params)
    new_image = warp(image, matrix, order=1)
    new_mask = warp(mask, matrix, order=0, mode="constant") if mask is not None else None
    new_boxes = warp_boxes(boxes, matrix, image.shape) if boxes is not None else None
    return new_image, new_mask, new_boxes


_IN_STAGE = False


def augment_training_set(samples: list[dict], config: dict[str, Any], seed: int, copies: int = 1) -> list[dict]:
    """訓練資料的增強。匯入控制的「前處理」環節（preprocess.py 的 augment_training_set）有就用它，
    否則用平台的做法（augment_samples）。"""
    global _IN_STAGE
    module = None if _IN_STAGE else runtime.stage_module("preprocess")
    custom = getattr(module, "augment_training_set", None)
    if custom is None:
        return augment_samples(samples, config, seed, copies)
    _IN_STAGE = True            # 自訂程式再呼叫這個函式時直接用平台的做法，不會無限遞迴
    try:
        out = custom(list(samples), {"augmentation": dict(config), "augmentation_copies": copies}, seed)
    finally:
        _IN_STAGE = False
    if not isinstance(out, list) or not all(isinstance(s, dict) and "image" in s for s in out):
        raise TypeError("preprocess.py 的 augment_training_set 必須回傳樣本（含 image 的 dict）的清單")
    return out


def augment_samples(samples: list[dict], config: dict[str, Any], seed: int, copies: int = 1) -> list[dict]:
    """在原始訓練樣本之外，每筆再產生 copies 筆增強樣本。驗證與測試資料不增強。"""
    if not augmentation_enabled(config) or copies < 1:
        return list(samples)
    rng = np.random.RandomState(seed)
    out = list(samples)
    for round_no in range(copies):
        for sample in samples:
            params = draw(config, rng)
            image, mask, boxes = augment(sample["image"], params, mask=sample.get("mask"), boxes=sample.get("boxes"))
            out.append({**sample, "id": f"{sample['id']}@aug{round_no + 1}", "image": image, "mask": mask,
                        "boxes": boxes, "augmentation": params})
    return out


# --------------------------------------------------------------------------- 樣本

def apply_labels(manifest: dict, config: dict) -> dict:
    """匯入控制的「標註」環節（labels.py 的 build_labels）。沒有 labels.py 時原樣傳回。
    這個環節只能刪除、改名、合併 Label；不能新增影像項目或改動影像檔案。"""
    module = runtime.stage_module("labels")
    if module is None:
        return manifest
    import copy

    labels = list((config.get("image") or {}).get("labels") or manifest.get("label_names") or [])
    out = module.build_labels(copy.deepcopy(manifest), {"labels": labels})
    if not isinstance(out, dict) or not isinstance(out.get("items"), list):
        raise TypeError(f"labels.py 的 build_labels 必須回傳 dict（含 items），實際是 {type(out).__name__}")
    files = {item["id"]: item["files"] for item in manifest["items"]}
    for item in out["items"]:
        if not isinstance(item, dict) or item.get("id") not in files or item.get("files") != files[item["id"]]:
            raise ValueError("labels.py 新增或改動了影像檔案，這個環節只能改 Label")
    if not out.get("label_names"):
        raise ValueError("labels.py 執行後沒有任何 Label（label_names 是空的）")
    return out


def load_samples(data_dir: Path, manifest: dict, size: tuple[int, int], *, want_mask: bool = False,
                 want_boxes: bool = False) -> list[dict]:
    """把 manifest 的項目展開成樣本（立體影像每張切片一筆），並完成 Resize 與正規化。"""
    samples = []
    for item in manifest["items"]:
        images = read_ref(data_dir, item["files"]["image"])
        masks = read_ref(data_dir, item["files"]["mask"]) if want_mask and "mask" in item["files"] else None
        if want_mask and (masks is None or len(masks) != len(images)):
            raise ValueError(f"項目「{item['id']}」缺少遮罩，或遮罩與影像的切片數不同")
        for index, image in enumerate(images):
            sample = {"id": item["id"] if len(images) == 1 else f"{item['id']}#{index}", "item": item["id"],
                      "group": item.get("group") or item["id"], "label": item.get("label"),
                      "image": prepare_image(image, size)}
            if masks is not None:
                sample["mask"] = resize(np.asarray(masks[index]).astype("int32"), size, order=0)
            if want_boxes:
                sample["boxes"] = scale_boxes(item.get("boxes") or [], image.shape, size)
            samples.append(sample)
    return samples


def split_samples(samples: list[dict], config: dict) -> tuple[dict[str, list[dict]], dict[str, Any]]:
    groups = runtime.split_groups([s["group"] for s in samples], config["split"], int(config["seed"]))
    where = {g: name for name, members in groups.items() for g in members}
    parts: dict[str, list[dict]] = {name: [] for name in runtime.SPLITS}
    for sample in samples:
        parts[where[sample["group"]]].append(sample)
    splits = {"unit": "sample", "groups": groups,
              **{name: [s["id"] for s in part] for name, part in parts.items()}}
    return parts, splits


def stack(samples: list[dict]) -> np.ndarray:
    return np.stack([s["image"] for s in samples]).astype("float32")[..., None]


# --------------------------------------------------------------------------- Keras

def keras_backend() -> str:
    """Keras 後端由環境變數 KERAS_BACKEND 決定：tensorflow（預設）或 torch（備案）。兩者輸出一樣是 H5。"""
    backend = os.environ.get("KERAS_BACKEND") or "tensorflow"
    if backend not in BACKENDS:
        raise ValueError(f"KERAS_BACKEND 必須是：{'、'.join(BACKENDS)}")
    os.environ["KERAS_BACKEND"] = backend       # 必須在 import keras 之前設定
    return backend


def keras_setup(seed: int):
    """固定亂數、執行緒數、啟用決定性運算：同資料、設定、種子在同一台機器（同一張 GPU 或 CPU）上
    得到逐位元相同的權重。看得到 GPU 就用 GPU（CPU 映像以 CUDA_VISIBLE_DEVICES="" 關掉）。"""
    os.environ.setdefault("TF_CPP_MIN_LOG_LEVEL", "2")
    backend = keras_backend()
    threads = int(os.environ.get("TRAIN_THREADS", "1"))
    if backend == "tensorflow":
        import tensorflow as tf

        try:
            tf.config.threading.set_intra_op_parallelism_threads(threads)
            tf.config.threading.set_inter_op_parallelism_threads(threads)
        except RuntimeError:
            pass  # 同一個程序第二次呼叫（推論服務載入第二個模型）：TensorFlow 已初始化，沿用第一次的設定
    else:
        os.environ.setdefault("CUBLAS_WORKSPACE_CONFIG", ":4096:8")    # cuBLAS 決定性運算的必要設定
        import torch

        torch.set_num_threads(threads)
        torch.use_deterministic_algorithms(True)
        torch.backends.cudnn.benchmark = False
    import keras

    keras.utils.set_random_seed(seed)
    if backend == "tensorflow":
        tf.config.experimental.enable_op_determinism()
    return keras


def device_info() -> dict[str, Any]:
    """記在模型卡：實際使用的 Keras 後端與運算裝置（GPU 型號或 CPU）。在 keras_setup 之後呼叫。"""
    backend = keras_backend()
    device = "CPU"
    if backend == "tensorflow":
        import tensorflow as tf

        gpus = tf.config.list_physical_devices("GPU")
        if gpus:
            device = tf.config.experimental.get_device_details(gpus[0]).get("device_name") or "GPU"
    else:
        import torch

        if torch.cuda.is_available():
            device = torch.cuda.get_device_name(0)
    return {"keras_backend": backend, "device": device}


def hyper(config: dict, **defaults) -> dict[str, Any]:
    return {**defaults, **(config.get("hyperparameters") or {})}


def save_h5(model, out_dir: Path, *, include_optimizer: bool = True) -> None:
    """預訓練骨幹的模型不存優化器狀態（Adam 的狀態是權重的兩倍大，推論用不到），也就不存損失函數：
    平台外載入不需要任何自訂物件。simple 模型維持原本的存法。"""
    import warnings

    with warnings.catch_warnings():
        warnings.simplefilter("ignore")  # Keras 3 會提醒 H5 是舊格式；契約指定交付 H5
        model.save(Path(out_dir) / "model.h5", include_optimizer=include_optimizer)


# --------------------------------------------------------------------------- 預訓練骨幹（ImageNet）
#
# 骨幹是 keras.applications 內建的網路，權重是 ImageNet 預訓練（不含最後的分類層，即 notop 檔）。
# 平台的 GPU 映像在建置時就把權重檔放進 /opt/keras-weights（正式機沒有網路）；匯出原始碼到別的電腦執行時，
# 找不到檔案就由 Keras 從網路下載，下載不了會說明怎麼處理。
# 模型的輸入一律是 Resize 後、正規化到 0～1 的單通道影像（與 simple 相同，推論方式不變）：
#   灰階 → 3 通道（Concatenate 同一張影像 3 次）→ 骨幹預訓練時的數值範圍（Rescaling）→ 骨幹
# 都是 Keras 內建層，H5 在平台外只要 keras 就能載入。

WEIGHTS_DIR_ENV = "PRETRAINED_WEIGHTS_DIR"
DEFAULT_WEIGHTS_DIR = "/opt/keras-weights"
WEIGHTS_MODE_ENV = "PRETRAINED_WEIGHTS"     # 設成 random 時不載入權重（隨機初始化），只用於測試
SIMPLE = "simple"
_TORCH_MEAN, _TORCH_STD = (0.485, 0.456, 0.406), (0.229, 0.224, 0.225)
BACKBONES: dict[str, dict[str, Any]] = {
    # skips：stride 2、4、8、16、32 的特徵層（分割與偵測的 U-Net 解碼器用）
    # scale、offset：0～1 的影像換成骨幹預訓練時的數值範圍（等同 keras.applications 各自的 preprocess_input）
    "densenet121": {
        "title": "DenseNet121", "application": "DenseNet121",
        "file": "densenet121_weights_tf_dim_ordering_tf_kernels_notop.h5",
        "sha256": "acdb8da1b8e1e82feebe6be07ef63ce75e8dcfb302eaa49065b9d0311c089d3e",
        "skips": ("conv1_relu", "pool2_relu", "pool3_relu", "pool4_relu", "relu"),
        # (x − ImageNet 平均) ÷ 標準差
        "scale": [1 / s for s in _TORCH_STD], "offset": [-m / s for m, s in zip(_TORCH_MEAN, _TORCH_STD)]},
    "efficientnetb0": {
        "title": "EfficientNetB0", "application": "EfficientNetB0",
        "file": "efficientnetb0_notop.h5",
        "sha256": "0683edcf6151811fb3ddd6f098ac48df644d74592c4919a5acdee1c37554add2",
        "skips": ("block2a_expand_activation", "block3a_expand_activation", "block4a_expand_activation",
                  "block6a_expand_activation", "top_activation"),
        # 骨幹內建正規化，只要換成 0～255
        "scale": 255.0, "offset": 0.0},
    "resnet50": {
        "title": "ResNet50", "application": "ResNet50",
        "file": "resnet50_weights_tf_dim_ordering_tf_kernels_notop.h5",
        "sha256": "66c8b43daff3fcc15bc4f30e3d2a167e21a14d9c9598a5394e5516471f4af504",
        "skips": ("conv1_relu", "conv2_block3_out", "conv3_block4_out", "conv4_block6_out", "conv5_block3_out"),
        # 0～255 減去 ImageNet 平均（BGR 順序；3 個通道是同一張灰階影像，順序不影響）
        "scale": 255.0, "offset": [-103.939, -116.779, -123.68]},
}
MIN_SIZE = 32       # keras.applications 的骨幹最小輸入 32×32
STRIDE = 32         # 骨幹縮小 32 倍；分割與偵測的解碼器要逐層對齊，Resize 必須是 32 的倍數


def backbone_title(name: str) -> str:
    return BACKBONES[name]["title"] if name in BACKBONES else "簡易卷積網路（simple）"


def check_backbone(name: str, size: tuple[int, int], *, multiple: bool) -> None:
    """骨幹名稱與 Resize 大小的檢查；錯誤訊息直接告訴使用者怎麼改。"""
    if name != SIMPLE and name not in BACKBONES:
        raise ValueError(f"不支援的骨幹網路「{name}」，可用：{'、'.join([*BACKBONES, SIMPLE])}")
    if name == SIMPLE:
        return
    if min(size) < MIN_SIZE:
        raise ValueError(f"預訓練骨幹（{backbone_title(name)}）的 Resize 高與寬至少要 {MIN_SIZE}，"
                         f"目前是 {size[0]}×{size[1]}；建議 224×224 或 256×256")
    if multiple and (size[0] % STRIDE or size[1] % STRIDE):
        raise ValueError(f"使用預訓練骨幹（{backbone_title(name)}）時，Resize 的高與寬必須是 {STRIDE} 的倍數"
                         f"（例如 224、256、512），目前是 {size[0]}×{size[1]}")


def pretrained_weights(name: str) -> tuple[Any, dict[str, Any]]:
    """回傳 (交給 keras.applications 的 weights, 模型卡記錄的權重來源)。
    先找 PRETRAINED_WEIGHTS_DIR（預設 /opt/keras-weights）內的檔案，沒有才讓 Keras 從網路下載。"""
    spec = BACKBONES[name]
    if os.environ.get(WEIGHTS_MODE_ENV) == "random":
        return None, {"weights": "random", "note": "PRETRAINED_WEIGHTS=random：隨機初始化，只用於測試"}
    path = Path(os.environ.get(WEIGHTS_DIR_ENV) or DEFAULT_WEIGHTS_DIR) / spec["file"]
    if path.is_file():
        digest = runtime.sha256_file(path)
        if digest != spec["sha256"]:
            raise ValueError(f"預訓練權重檔 {path} 的 SHA-256 與預期不同（檔案可能損壞或被換掉），"
                             "請重新建置 GPU 映像或重新下載權重檔")
        return str(path), {"weights": "imagenet", "file": spec["file"], "sha256": digest}
    return "imagenet", {"weights": "imagenet", "file": spec["file"], "sha256": spec["sha256"], "downloaded": True}


def backbone(keras, name: str, size: tuple[int, int], *, features: bool = False):
    """預訓練骨幹（子模型）。features=True 時輸出 stride 2、4、8、16、32 五層特徵（U-Net 解碼器用），
    否則只輸出最後一層。回傳 (骨幹, 權重來源)。"""
    spec = BACKBONES[name]
    weights, source = pretrained_weights(name)
    try:
        base = getattr(keras.applications, spec["application"])(
            include_top=False, weights=weights, input_shape=(int(size[0]), int(size[1]), 3))
    except Exception as exc:  # noqa: BLE001
        if weights != "imagenet":
            raise
        folder = os.environ.get(WEIGHTS_DIR_ENV) or DEFAULT_WEIGHTS_DIR
        raise RuntimeError(
            f"找不到 {spec['title']} 的 ImageNet 預訓練權重，也無法從網路下載（{type(exc).__name__}：{exc}）。"
            f"請把權重檔 {spec['file']} 放在 {folder}（或以環境變數 {WEIGHTS_DIR_ENV} 指定資料夾），"
            f"或把超參數 backbone 改成 {SIMPLE}（不使用預訓練）") from exc
    if not features:
        return base, source
    outputs = [base.get_layer(layer).output for layer in spec["skips"]]
    return keras.Model(base.input, outputs, name=f"{name}_encoder"), source


def image_to_rgb(keras, inputs, name: str):
    """單通道 0～1 影像 → 3 通道、骨幹預訓練時的數值範圍。只用 Concatenate 與 Rescaling（Keras 內建層）。"""
    spec = BACKBONES[name]
    rgb = keras.layers.Concatenate(axis=-1, name="gray_to_rgb")([inputs, inputs, inputs])
    return keras.layers.Rescaling(spec["scale"], spec["offset"], name="imagenet_scale")(rgb)


def conv_block(keras, x, filters: int, name: str):
    """(3×3 卷積 → GroupNormalization → ReLU) × 2。
    不用 BatchNorm：醫學影像的資料少、批次小，BatchNorm 的移動平均在幾百步內還追不上訓練時的統計值，
    訓練時表現正常、預測時卻整張圖判錯；GroupNormalization 每張影像各自正規化，訓練與預測一致。"""
    layers = keras.layers
    for k in (1, 2):
        x = layers.Conv2D(filters, 3, padding="same", use_bias=False, name=f"{name}_conv{k}")(x)
        x = layers.GroupNormalization(groups=min(8, filters), name=f"{name}_gn{k}")(x)
        x = layers.Activation("relu", name=f"{name}_relu{k}")(x)
    return x


def unet_decoder(keras, skips: list, filters: tuple[int, ...], name: str = "decoder"):
    """U-Net 解碼器：由 stride 32 的特徵開始，每層放大 2 倍（最近鄰，GPU 上可重現）再接上同大小的骨幹特徵。
    filters 有幾個就放大幾次：4 次到 stride 2，3 次到 stride 4。"""
    layers = keras.layers
    x = skips[-1]
    for i, (skip, f) in enumerate(zip(reversed(skips[:-1]), filters)):
        x = layers.UpSampling2D(2, interpolation="nearest", name=f"{name}{i + 1}_up")(x)
        x = layers.Concatenate(name=f"{name}{i + 1}_concat")([x, skip])
        x = conv_block(keras, x, f, f"{name}{i + 1}")
    return x


def set_backbone_trainable(keras, encoder, trainable: bool) -> None:
    """凍結或解凍骨幹。BatchNorm 一律維持凍結（推論模式，沿用 ImageNet 的統計值）：
    醫學影像的批次通常很小，以小批次更新 BatchNorm 的統計值反而不穩。"""
    encoder.trainable = trainable
    if trainable:
        for layer in encoder.layers:
            if isinstance(layer, keras.layers.BatchNormalization):
                layer.trainable = False


def fit_pretrained(keras, model, encoder, *, hp: dict, x, y, compile_args: dict, sample_weight=None) -> list[dict]:
    """預訓練骨幹的兩段式訓練：
      1. 前 freeze_epochs 回合凍結骨幹，只訓練新加的部分（避免一開始的大誤差破壞預訓練權重）
      2. 解凍骨幹（BatchNorm 除外），以同一個學習率訓練到 epochs 回合
    每段重新編譯（Adam）。回傳兩段的訓練紀錄（每回合的損失）。"""
    epochs = int(hp["epochs"])
    warmup = max(0, min(int(hp.get("freeze_epochs", 0)), epochs))
    history = []
    for start, stop, trainable in ((0, warmup, False), (warmup, epochs, True)):
        if stop <= start:
            continue
        set_backbone_trainable(keras, encoder, trainable)
        model.compile(optimizer=keras.optimizers.Adam(float(hp["learning_rate"])), **compile_args)
        print(f"{'凍結骨幹' if not trainable else '微調整個模型'}：第 {start + 1}～{stop} 回合", flush=True)
        fit = model.fit(x, y, sample_weight=sample_weight, initial_epoch=start, epochs=stop,
                        batch_size=int(hp["batch_size"]), shuffle=True, verbose=2)
        history.append({"stage": "frozen" if not trainable else "fine_tune", "epochs": [start + 1, stop],
                        "loss": [round(float(v), 6) for v in fit.history.get("loss", [])]})
    return history


def backbone_card(name: str, source: dict[str, Any] | None) -> dict[str, Any]:
    """模型卡的 model 欄位：架構與預訓練權重的來源（報表與重現用）。"""
    if name == SIMPLE:
        return {"backbone": SIMPLE, "title": backbone_title(SIMPLE), "pretrained": None}
    return {"backbone": name, "title": backbone_title(name), "pretrained": source}


# --------------------------------------------------------------------------- 物件偵測（CenterNet）：目標與解碼（只用 numpy）
#
# 模型在 stride 4 的網格上輸出三張圖：
#   heatmap (H/4, W/4, 類別數)  每格是某類物件中心的機率（sigmoid）
#   size    (H/4, W/4, 2)       方框的寬、高（以影像寬、高正規化到 0～1）
#   offset  (H/4, W/4, 2)       物件中心在格子內的位置（0～1）
# 解碼：heatmap 取 3×3 區域內的最大值（局部峰值）→ 依分數取前 max_boxes 個、分數 ≥ 門檻 → 換算成方框。

DETECTION_STRIDE = 4


def detection_targets(boxes_per_image: list[list[dict]], labels: list[str], size: tuple[int, int],
                      stride: int = DETECTION_STRIDE) -> dict[str, np.ndarray]:
    """方框標註 → 三張目標圖，以及 size／offset 只在物件中心計算損失用的樣本權重。"""
    height, width = int(size[0]) // stride, int(size[1]) // stride
    n, classes = len(boxes_per_image), len(labels)
    heat = np.zeros((n, height, width, classes), dtype="float32")
    wh = np.zeros((n, height, width, 2), dtype="float32")
    off = np.zeros((n, height, width, 2), dtype="float32")
    centre = np.zeros((n, height, width), dtype="float32")
    rows, cols = np.arange(height, dtype="float32")[:, None], np.arange(width, dtype="float32")[None, :]
    for i, boxes in enumerate(boxes_per_image):
        for box in boxes:
            if box.get("label") not in labels:
                continue
            x, y, w, h = (float(v) for v in box["bbox"])
            if w <= 0 or h <= 0:
                continue
            cx, cy = (x + w / 2) / stride, (y + h / 2) / stride
            col, row = min(int(cx), width - 1), min(int(cy), height - 1)
            # 以方框大小決定高斯的寬度（方框越大，中心附近越多格算「接近中心」）
            sx, sy = max(w / stride / 6, 0.5), max(h / stride / 6, 0.5)
            k = labels.index(box["label"])
            blob = np.exp(-((cols - col) ** 2 / (2 * sx ** 2) + (rows - row) ** 2 / (2 * sy ** 2)))
            heat[i, :, :, k] = np.maximum(heat[i, :, :, k], blob)
            heat[i, row, col, k] = 1.0
            wh[i, row, col] = (w / size[1], h / size[0])
            off[i, row, col] = (cx - col, cy - row)
            centre[i, row, col] = 1.0
    # 損失以「每張影像的物件數」平均（CenterNet 的作法）：Keras 的損失是對所有格子平均，所以權重乘上格子數
    count = np.maximum(centre.sum(axis=(1, 2)), 1.0)[:, None, None]
    cells = float(height * width)
    return {"heatmap": heat, "size": wh, "offset": off,
            "heatmap_weight": np.broadcast_to(cells / count, centre.shape).astype("float32"),
            "box_weight": (centre * cells / count).astype("float32")}


def _peaks(heat: np.ndarray) -> np.ndarray:
    """3×3 區域內的最大值才保留（取代 NMS）。heat：(H, W, C)。"""
    padded = np.pad(heat, ((1, 1), (1, 1), (0, 0)), constant_values=-np.inf)
    h, w = heat.shape[:2]
    neighbours = np.max(np.stack([padded[dy:dy + h, dx:dx + w] for dy in range(3) for dx in range(3)]), axis=0)
    return np.where(heat >= neighbours, heat, 0.0)


def decode_detections(heatmap: np.ndarray, size: np.ndarray, offset: np.ndarray, image_size: tuple[int, int], *,
                      max_boxes: int, threshold: float, stride: int = DETECTION_STRIDE) -> list[dict]:
    """單張影像的輸出 → [{"class": 類別編號（0 起算）, "score", "bbox": [x, y, 寬, 高]（Resize 後的像素）}]。"""
    heat = _peaks(np.asarray(heatmap, dtype="float32"))
    flat = heat.reshape(-1)
    order = np.argsort(-flat, kind="stable")[:max(int(max_boxes), 0)]
    classes = heat.shape[-1]
    out = []
    for index in order:
        score = float(flat[index])
        if score < threshold:
            break
        cell, k = divmod(int(index), classes)
        row, col = divmod(cell, heat.shape[1])
        sw, sh = (float(np.clip(v, 0.0, 1.0)) for v in size[row, col, :2])
        bw, bh = sw * image_size[1], sh * image_size[0]
        cx, cy = (col + float(offset[row, col, 0])) * stride, (row + float(offset[row, col, 1])) * stride
        out.append({"class": k, "score": score, "bbox": [cx - bw / 2, cy - bh / 2, bw, bh]})
    return out


def box_iou(a, b) -> float:
    """兩個 [x, y, 寬, 高] 方框的 IoU。"""
    x0, y0 = max(a[0], b[0]), max(a[1], b[1])
    x1, y1 = min(a[0] + a[2], b[0] + b[2]), min(a[1] + a[3], b[1] + b[3])
    inter = max(0.0, x1 - x0) * max(0.0, y1 - y0)
    union = a[2] * a[3] + b[2] * b[3] - inter
    return float(inter / union) if union > 0 else 0.0


def detection_metrics(predicted: list[list[dict]], truth: list[list[dict]], classes: int) -> dict[str, Any]:
    """map50：每類的平均精確度（IoU ≥ 0.5 算找到，VOC 的全點內插）再對有標註的類別平均；
    mean_iou：每個標註方框與同類預測方框的最大 IoU 的平均（沒有預測算 0）；
    precision、recall：IoU ≥ 0.5 的配對。predicted／truth 的方框以 class 標類別。"""
    aps, ious, hits, total_pred, total_true = [], [], 0, 0, 0
    for k in range(classes):
        scored, positives = [], 0
        for image, (preds, trues) in enumerate(zip(predicted, truth)):
            p = sorted((b for b in preds if b["class"] == k), key=lambda b: -b["score"])
            t = [b for b in trues if b["class"] == k]
            positives += len(t)
            used = set()
            for box in p:
                best, match = 0.0, None
                for j, gt in enumerate(t):
                    overlap = box_iou(box["bbox"], gt["bbox"])
                    if overlap > best and j not in used:
                        best, match = overlap, j
                hit = best >= 0.5
                if hit:
                    used.add(match)
                scored.append((box["score"], hit))
            ious += [max((box_iou(gt["bbox"], b["bbox"]) for b in p), default=0.0) for gt in t]
            hits += len(used)
            total_pred += len(p)
        total_true += positives
        if positives:
            scored.sort(key=lambda s: -s[0])
            tp = np.cumsum([s[1] for s in scored]) if scored else np.zeros(0)
            recall = np.r_[0.0, tp / positives] if scored else np.array([0.0])
            precision = np.r_[1.0, tp / np.arange(1, len(scored) + 1)] if scored else np.array([1.0])
            precision = np.maximum.accumulate(precision[::-1])[::-1]
            aps.append(float(np.sum(np.diff(recall) * precision[1:])))
    return {"map50": float(np.mean(aps)) if aps else None,
            "mean_iou": float(np.mean(ious)) if ious else None,
            "precision": float(hits / total_pred) if total_pred else None,
            "recall": float(hits / total_true) if total_true else None}


def image_config(config: dict) -> tuple[tuple[int, int], dict[str, Any]]:
    image = config.get("image") or {}
    size = tuple(int(v) for v in image.get("resize", (32, 32)))
    return size, normalise_augmentation(config.get("augmentation"))


# --------------------------------------------------------------------------- 分類指標（只用 numpy，匯出原始碼也能跑）

MAX_ROC_POINTS = 200


def _evenly(n: int, limit: int) -> list[int]:
    """n 個點超過 limit 時以固定間隔取樣（含頭尾），結果只跟 n 有關。"""
    if n <= limit:
        return list(range(n))
    return sorted({int(i) for i in np.linspace(0, n - 1, limit).round()})


def roc_curve(positive: np.ndarray, score: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """ROC 曲線的 (偽陽性率, 真陽性率)，由 (0, 0) 開始；同分數視為同一個門檻。需要兩類都有資料。"""
    order = np.argsort(-np.asarray(score, dtype="float64"), kind="mergesort")
    s, y = np.asarray(score, dtype="float64")[order], np.asarray(positive, dtype=bool)[order]
    idx = np.r_[np.where(np.diff(s))[0], len(y) - 1]
    tps = np.cumsum(y)[idx]
    fps = idx + 1 - tps
    tps, fps = np.r_[0, tps], np.r_[0, fps]
    return fps / fps[-1], tps / tps[-1]


def auc_of(fpr: np.ndarray, tpr: np.ndarray) -> float:
    return float(np.sum(np.diff(fpr) * (tpr[1:] + tpr[:-1]) / 2))


def classification_metrics(truth: np.ndarray, probs: np.ndarray, labels: list[str]) -> dict[str, Any]:
    """準確率；二分類另有敏感度、特異度、AUC 與 ROC（陽性＝labels 的第二個，最多 200 點）；
    多分類另有各類別召回率（recall_per_class，該類在這份資料沒有影像時為 None）。"""
    truth = np.asarray(truth, dtype="int64")
    probs = np.asarray(probs, dtype="float64")
    predicted = probs.argmax(axis=1)
    out: dict[str, Any] = {"accuracy": float((predicted == truth).mean())}
    if len(labels) == 2:
        positive, hit = truth == 1, predicted == 1
        if positive.any():
            out["sensitivity"] = float((hit & positive).sum() / positive.sum())
        if (~positive).any():
            out["specificity"] = float((~hit & ~positive).sum() / (~positive).sum())
        if positive.any() and (~positive).any():
            fpr, tpr = roc_curve(positive, probs[:, 1])
            out["auc"] = auc_of(fpr, tpr)
            keep = _evenly(len(fpr), MAX_ROC_POINTS)
            out["roc"] = {"positive": labels[1], "fpr": [round(float(fpr[i]), 6) for i in keep],
                          "tpr": [round(float(tpr[i]), 6) for i in keep]}
    else:
        out["recall_per_class"] = {
            label: (float((predicted[truth == k] == k).mean()) if (truth == k).any() else None)
            for k, label in enumerate(labels)}
    return out


def classification_charts(kind: str, subset: str, truth: np.ndarray, probs: np.ndarray, labels: list[str],
                          metrics: dict[str, Any]) -> dict[str, Any]:
    """結果圖表（charts.json，格式與表格範本相同）：混淆矩陣、二分類的 ROC。"""
    truth = np.asarray(truth, dtype="int64")
    predicted = np.asarray(probs).argmax(axis=1)
    matrix = [[int(((truth == i) & (predicted == j)).sum()) for j in range(len(labels))] for i in range(len(labels))]
    roc = metrics.get("roc")
    return {"version": 1, "kind": kind, "subset": subset, "rows": int(len(truth)),
            "confusion_matrix": {"labels": list(labels), "matrix": matrix},
            "roc": ({"positive": roc["positive"], "auc": round(float(metrics["auc"]), 6),
                     "points": [[x, y] for x, y in zip(roc["fpr"], roc["tpr"])]} if roc else None),
            "feature_importance": None, "regression": None}
