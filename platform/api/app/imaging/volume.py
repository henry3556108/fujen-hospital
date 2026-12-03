"""把匯入的 NIfTI／ITK（.mha、.nrrd）讀成 numpy 陣列，切成可在網頁顯示的切面（「檔案與配對」→「檢視」）。

只用 numpy（API 映像本來就有），不加 nibabel／SimpleITK：只讀未壓縮、gzip（NIfTI、NRRD）、zlib（MHA）
與 NRRD 文字編碼的單一通道影像。切面一律沿第三軸（通常是 axial），4D 以上只取第一個時間點。

方向：只看方向矩陣對角線的正負號，讓畫面接近放射科慣例（病人右側在畫面左側、前側在上）。
NIfTI 是 RAS，ITK（MHA、NRRD 的 LPS 空間）是 LPS；斜切（非對角）的方向不另外重取樣。
"""
from __future__ import annotations

import base64
import gzip
import io
import math
import os
import re
import struct
import threading
import zlib
from collections import OrderedDict
from dataclasses import dataclass, field

import numpy as np

from app.imaging.formats import MET_DTYPES, InvalidFile, mha_header, nrrd_header

DEFAULT_VIEW_MAX_MB = 256
_NIFTI_DTYPES = {2: "u1", 4: "i2", 8: "i4", 16: "f4", 64: "f8", 256: "i1", 512: "u2", 768: "u4",
                 1024: "i8", 1280: "u8"}
MAX_LABELS = 255


def view_max_bytes() -> int:
    """單一影像載入記憶體的上限（解壓後）。IMAGING_VIEW_MAX_MB，預設 256 MB；超過就不在網頁預覽。"""
    return int(float(os.environ.get("IMAGING_VIEW_MAX_MB", DEFAULT_VIEW_MAX_MB)) * 1024 * 1024)


@dataclass
class Volume:
    data: np.ndarray            # (切面, 列, 行)，原始型別
    slope: float = 1.0
    intercept: float = 0.0
    flip_rows: bool = False
    flip_cols: bool = False
    _stats: dict = field(default_factory=dict, repr=False)

    @property
    def shape(self) -> tuple[int, int, int]:
        return tuple(int(x) for x in self.data.shape)  # type: ignore[return-value]

    def plane(self, index: int, flip_rows: bool | None = None, flip_cols: bool | None = None) -> np.ndarray:
        a = self.data[index]
        if self.flip_rows if flip_rows is None else flip_rows:
            a = a[::-1, :]
        if self.flip_cols if flip_cols is None else flip_cols:
            a = a[:, ::-1]
        return a

    # ---- 影像：轉成 int16＋線性換算（像 DICOM 的 Rescale Slope／Intercept） ----

    def _encoding(self) -> tuple[float, float, float, float]:
        """（raw→值的 slope, intercept, 預設窗中心, 窗寬）；整個影像只算一次。"""
        if "enc" not in self._stats:
            d = self.data
            sample = d.reshape(-1)
            if sample.size > 2_000_000:
                sample = sample[:: sample.size // 1_000_000]
            sample = sample[np.isfinite(sample)] if d.dtype.kind == "f" else sample
            lo = float(np.nanmin(d)) if d.size else 0.0
            hi = float(np.nanmax(d)) if d.size else 0.0
            if not math.isfinite(lo) or not math.isfinite(hi):
                lo, hi = 0.0, 0.0
            if d.dtype.kind in "iub" and lo >= -32768 and hi <= 32767:
                s, i = 1.0, 0.0
            else:
                s = (hi - lo) / 65535 or 1.0
                i = lo + 32768 * s
            p_lo, p_hi = (np.percentile(sample, [0.5, 99.5]) if sample.size else (0.0, 0.0))
            p_lo, p_hi = float(p_lo) * self.slope + self.intercept, float(p_hi) * self.slope + self.intercept
            if p_hi <= p_lo:
                p_lo, p_hi = lo * self.slope + self.intercept, hi * self.slope + self.intercept
            self._stats["enc"] = (s * self.slope, i * self.slope + self.intercept,
                                  (p_lo + p_hi) / 2, max(1.0, p_hi - p_lo))
        return self._stats["enc"]

    def window(self) -> dict:
        _, _, center, width = self._encoding()
        return {"center": round(center, 3), "width": round(width, 3)}

    def encode_plane(self, index: int) -> dict:
        slope, intercept, _, _ = self._encoding()
        a = self.plane(index)
        if slope == self.slope and intercept == self.intercept and a.dtype.kind in "iub":
            raw = a.astype("<i2")
        else:
            # 值 = raw × slope + intercept；反推 raw
            base_s, base_i = slope / self.slope, (intercept - self.intercept) / self.slope
            f = np.nan_to_num(a.astype(np.float64), nan=base_i - 32768 * base_s)
            raw = np.clip(np.round((f - base_i) / base_s), -32768, 32767).astype("<i2")
        return {"pixels": base64.b64encode(np.ascontiguousarray(raw).tobytes()).decode(),
                "slope": slope, "intercept": intercept}

    # ---- 標註：整數值 → 1..N 的索引，0 是背景 ----

    def label_values(self) -> list[int]:
        if "labels" not in self._stats:
            d = self.data
            values = np.unique(np.rint(d).astype(np.int64) if d.dtype.kind == "f" else d)
            self._stats["labels"] = [int(v) for v in values if v != 0][:MAX_LABELS]
        return self._stats["labels"]

    def encode_mask(self, index: int, flip_rows: bool, flip_cols: bool) -> str:
        a = self.plane(index, flip_rows, flip_cols)
        if a.dtype.kind == "f":
            a = np.rint(a).astype(np.int64)
        values = np.asarray(self.label_values(), dtype=np.int64)
        out = np.zeros(a.shape, dtype=np.uint8)
        if values.size:
            pos = np.searchsorted(values, a)
            hit = (pos < values.size) & (values[np.minimum(pos, values.size - 1)] == a)
            out[hit] = (pos[hit] + 1).astype(np.uint8)
        return base64.b64encode(np.ascontiguousarray(out).tobytes()).decode()


# ---------- 讀檔 ----------

def _bounded_inflate(data: bytes, wbits: int, limit: int, what: str) -> bytes:
    d = zlib.decompressobj(wbits=wbits)
    try:
        out = d.decompress(data, limit + 1)
    except zlib.error as exc:
        raise InvalidFile(f"{what} 解壓縮失敗") from exc
    if len(out) > limit:
        raise InvalidFile(f"{what} 解壓縮後超過網頁預覽上限 {limit // 1024 // 1024} MB")
    return out


def _gunzip(data: bytes, limit: int, what: str) -> bytes:
    """gzip（可多個 member、尾端補 0）解壓，最多 limit 位元組；超過就拒絕（防壓縮炸彈）。"""
    try:
        with gzip.GzipFile(fileobj=io.BytesIO(data)) as g:
            out = g.read(limit + 1)
    except (OSError, EOFError, zlib.error) as exc:
        raise InvalidFile(f"{what} 解壓縮失敗") from exc
    if len(out) > limit:
        raise InvalidFile(f"{what} 解壓縮後超過網頁預覽上限 {limit // 1024 // 1024} MB")
    return out


def _to_volume(flat: np.ndarray, sizes: list[int], what: str) -> np.ndarray:
    """sizes 快軸在前（x, y, z, ...）→ (z, y, x)；4D 以上取第一個時間點，2D 變成 1 張切面。"""
    if len(sizes) < 2:
        raise InvalidFile(f"{what} 只有一個維度，無法顯示成影像")
    need = math.prod(sizes)
    if flat.size < need:
        raise InvalidFile(f"{what} 影像資料不完整")
    a = flat[:need].reshape(list(reversed(sizes)))
    while a.ndim > 3:
        a = a[0]
    if a.ndim == 2:
        a = a[np.newaxis]
    return a


def _check_size(nbytes: int, limit: int) -> None:
    if nbytes > limit:
        raise InvalidFile(f"影像解壓後 {nbytes / 1024 / 1024:.0f} MB，超過網頁預覽上限 {limit // 1024 // 1024} MB"
                          "（可調 IMAGING_VIEW_MAX_MB）")


def read_nifti(data: bytes, limit: int) -> Volume:
    raw = _gunzip(data, limit + 352, "NIfTI") if data[:2] == b"\x1f\x8b" else data
    if len(raw) < 348:
        raise InvalidFile("NIfTI 標頭不完整")
    endian = "<" if struct.unpack_from("<i", raw, 0)[0] == 348 else ">"
    dim = struct.unpack_from(endian + "8h", raw, 40)
    sizes = list(dim[1: dim[0] + 1])
    code = struct.unpack_from(endian + "h", raw, 70)[0]
    if code not in _NIFTI_DTYPES:
        raise InvalidFile(f"NIfTI 資料型別 {code} 不支援網頁預覽（彩色或複數影像請用其他軟體檢視）")
    dtype = np.dtype(endian + _NIFTI_DTYPES[code])
    offset = int(struct.unpack_from(endian + "f", raw, 108)[0])
    _check_size(math.prod(sizes) * dtype.itemsize, limit)
    flat = np.frombuffer(raw, dtype=dtype, offset=offset, count=min(math.prod(sizes), (len(raw) - offset) // dtype.itemsize))
    slope, inter = struct.unpack_from(endian + "2f", raw, 112)
    if not math.isfinite(slope) or slope == 0:
        slope, inter = 1.0, 0.0
    qform, sform = struct.unpack_from(endian + "2h", raw, 252)
    i_x = j_y = 0.0
    if sform > 0:
        srow = struct.unpack_from(endian + "12f", raw, 280)
        i_x, j_y = srow[0], srow[5]
    elif qform > 0:
        b, c, d = struct.unpack_from(endian + "3f", raw, 256)
        a = math.sqrt(max(0.0, 1 - b * b - c * c - d * d))
        i_x, j_y = a * a + b * b - c * c - d * d, a * a + c * c - b * b - d * d
    vol = _to_volume(flat, sizes, "NIfTI")
    # RAS：i 往病人右（+x）時左右翻；j 往前（+y）時上下翻
    return Volume(vol, float(slope), float(inter if math.isfinite(inter) else 0.0), flip_rows=j_y > 0,
                  flip_cols=i_x > 0)


def read_mha(data: bytes, limit: int) -> Volume:
    header, pos = mha_header(data)
    try:
        sizes = [int(x) for x in header["DimSize"].split()]
        dtype = np.dtype(MET_DTYPES[header["ElementType"]])
    except (KeyError, ValueError) as exc:
        raise InvalidFile("MetaImage 標頭缺少 DimSize／ElementType") from exc
    if int(header.get("ElementNumberOfChannels", "1")) != 1:
        raise InvalidFile("多通道（彩色、向量）MetaImage 不支援網頁預覽")
    msb = (header.get("BinaryDataByteOrderMSB") or header.get("ElementByteOrderMSB") or "False").lower() == "true"
    dtype = dtype.newbyteorder(">" if msb else "<")
    _check_size(math.prod(sizes) * dtype.itemsize, limit)
    body = data[pos:]
    if header.get("CompressedData", "False").lower() == "true":
        body = _bounded_inflate(body, 15 + 32, limit, "MetaImage")   # zlib 或 gzip 標頭都接受
    flat = np.frombuffer(body, dtype=dtype, count=min(math.prod(sizes), len(body) // dtype.itemsize))
    flip_rows = flip_cols = False
    matrix = header.get("TransformMatrix") or header.get("Rotation") or header.get("Orientation")
    if matrix:
        try:
            m = [float(x) for x in matrix.split()]
            n = len(sizes)
            if len(m) == n * n and n >= 2:
                # LPS：i 往病人右（−x）時左右翻；j 往前（−y）時上下翻
                flip_cols, flip_rows = m[0] < 0, m[n + 1] < 0
        except ValueError:
            pass
    return Volume(_to_volume(flat, sizes, "MetaImage"), flip_rows=flip_rows, flip_cols=flip_cols)


def _nrrd_vector(text: str) -> list[float] | None:
    text = text.strip()
    if text.lower() == "none" or not text.startswith("("):
        return None
    return [float(x) for x in text.strip("()").split(",")]


def read_nrrd(data: bytes, limit: int) -> Volume:
    h = nrrd_header(data)
    dtype = np.dtype((">" if h.big_endian else "<") + h.dtype)
    count = math.prod(h.sizes)
    _check_size(count * dtype.itemsize, limit)
    body = data[h.offset:]
    if h.encoding == "gzip":
        body = _gunzip(body, limit, "NRRD")
    if h.encoding == "text":
        flat = np.array(body.decode("latin-1").split()[:count], dtype=np.float64).astype(dtype.newbyteorder("="))
    else:
        flat = np.frombuffer(body, dtype=dtype, count=min(count, len(body) // dtype.itemsize))
    sizes = list(h.sizes)
    flip_rows = flip_cols = False
    directions = h.fields.get("space directions")
    if directions:
        try:
            vectors = [_nrrd_vector(v) for v in re.findall(r"\([^)]*\)|none", directions, re.IGNORECASE)]
        except ValueError:
            vectors = []
        if vectors and vectors[0] is None:      # 第一軸是通道（向量、RGB）
            if sizes[0] != 1:
                raise InvalidFile("多通道（彩色、向量）NRRD 不支援網頁預覽")
            sizes, vectors = sizes[1:], vectors[1:]
            flat = flat[: math.prod(sizes)]
        spatial = [v for v in vectors if v]
        if len(spatial) >= 2 and len(spatial[0]) >= 2 and len(spatial[1]) >= 2:
            space = h.fields.get("space", "left-posterior-superior").lower()
            ras = space.startswith("right-anterior") or space.startswith("ras") or space.startswith("scanner-xyz")
            sign = -1 if ras else 1                  # 換成 LPS
            flip_cols, flip_rows = sign * spatial[0][0] < 0, sign * spatial[1][1] < 0
    return Volume(_to_volume(flat, sizes, "NRRD"), flip_rows=flip_rows, flip_cols=flip_cols)


def read_volume(filename: str, data: bytes, limit: int | None = None) -> Volume:
    limit = limit or view_max_bytes()
    lower = filename.lower()
    if lower.endswith((".nii", ".nii.gz")):
        return read_nifti(data, limit)
    if lower.endswith(".mha"):
        return read_mha(data, limit)
    if lower.endswith(".nrrd"):
        return read_nrrd(data, limit)
    raise InvalidFile("這個檔案不是 NIfTI 或 ITK 影像")


# ---------- 快取：同一個檔案逐切面瀏覽時不必每次重讀 ----------

class VolumeCache:
    def __init__(self, budget: int | None = None):
        self._items: OrderedDict[str, Volume] = OrderedDict()
        self._lock = threading.Lock()
        self.budget = budget

    def get(self, key: str, load) -> Volume:
        with self._lock:
            hit = self._items.get(key)
            if hit is not None:
                self._items.move_to_end(key)
                return hit
        vol = load()
        budget = self.budget or view_max_bytes()
        with self._lock:
            self._items[key] = vol
            self._items.move_to_end(key)
            while len(self._items) > 1 and sum(v.data.nbytes for v in self._items.values()) > budget:
                self._items.popitem(last=False)
        return vol

    def clear(self) -> None:
        with self._lock:
            self._items.clear()


cache = VolumeCache()

