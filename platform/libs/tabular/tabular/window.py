"""Time-window aggregation: long-format events -> one row per anchor (patient or encounter).

Typical use: nursing vital signs ("one measurement of one item per row") plus an encounter table that holds
the admission time. For every anchor row and every (item, window, aggregation) the function produces one
feature column, e.g. ``HR_max_0_3h`` = highest heart rate from admission up to 3 hours after it.

Rules (also shown to users):

* Window ``[start, end)`` is in hours relative to the anchor time: an event at offset ``h`` hours counts when
  ``start <= h < end``. Negative starts look back before the anchor (``-24`` to ``0`` = the day before).
* Times are ISO 8601. Values without a time zone are taken as Taiwan time (UTC+8); values with a zone are
  converted. Unparseable times are skipped and counted in the report.
* Values must be numeric; non-numeric values are skipped and counted.
* ``first`` / ``last`` follow event time; ties keep file order.
* An anchor with no event in a window gets an empty cell (missing), never 0 -- except ``count``, which is 0.
* Events whose key has no anchor row are ignored and counted.

Two input layouts are accepted:

* long: ``item_column`` (e.g. item_code) + ``value_column`` (e.g. value); ``items`` picks the item codes.
* wide: ``value_columns`` (e.g. heart_rate, spo2 from a monitor export); each column is an item.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd

from tabular.columns import require_columns
from tabular.errors import TabularError
from tabular.jsonutil import to_jsonable

LOCAL_OFFSET = "+08:00"
AGGREGATIONS: dict[str, str] = {
    "max": "最大",
    "min": "最小",
    "mean": "平均",
    "median": "中位數",
    "first": "第一筆",
    "last": "最後一筆",
    "count": "筆數",
    "std": "標準差",
    "sum": "總和",
}
MAX_WINDOWS = 12
MAX_ITEMS = 50
MAX_FEATURES = 600
MAX_HOURS = 24 * 365
_TZ_SUFFIX = re.compile(r"(?:Z|[+-]\d{2}:?\d{2})$", re.IGNORECASE)
_SAFE = re.compile(r"[^0-9A-Za-z一-鿿]+")


@dataclass(frozen=True)
class Window:
    start: float
    end: float

    @property
    def label(self) -> str:
        return f"{_hours(self.start)}_{_hours(self.end)}h"


def _hours(h: float) -> str:
    text = f"{abs(h):g}".replace(".", "p")
    return f"m{text}" if h < 0 else text


@dataclass(frozen=True)
class WindowSpec:
    anchor_key: str
    anchor_time: str
    event_key: str
    event_time: str
    windows: tuple[Window, ...]
    aggregations: tuple[str, ...]
    item_column: str | None = None
    value_column: str | None = None
    items: tuple[str, ...] = ()
    value_columns: tuple[str, ...] = ()
    keep_columns: tuple[str, ...] = ()

    @classmethod
    def from_dict(cls, data: Any) -> "WindowSpec":
        if not isinstance(data, dict):
            raise TabularError("彙總設定必須是物件", code="invalid_window_spec")

        def text(name: str, required: bool = True) -> str | None:
            value = data.get(name)
            if value is None or (isinstance(value, str) and not value.strip()):
                if required:
                    raise TabularError(f"請指定 {name}", code="invalid_window_spec", detail={"field": name})
                return None
            if not isinstance(value, str):
                raise TabularError(f"{name} 必須是欄位名稱", code="invalid_window_spec", detail={"field": name})
            return value.strip()

        def names(name: str) -> tuple[str, ...]:
            value = data.get(name) or []
            if not isinstance(value, list) or not all(isinstance(v, (str, int, float)) for v in value):
                raise TabularError(f"{name} 必須是清單", code="invalid_window_spec", detail={"field": name})
            return tuple(dict.fromkeys(str(v).strip() for v in value if str(v).strip()))

        raw_windows = data.get("windows")
        if not isinstance(raw_windows, list) or not raw_windows:
            raise TabularError("請至少設定一個時間區間", code="invalid_window_spec", detail={"field": "windows"})
        windows: list[Window] = []
        for i, w in enumerate(raw_windows):
            try:
                start, end = float(w["start"]), float(w["end"])
            except (TypeError, KeyError, ValueError):
                raise TabularError(f"第 {i + 1} 個時間區間需要數字的 start 與 end（小時）", code="invalid_window_spec",
                                   detail={"field": "windows", "index": i}) from None
            if not (np.isfinite(start) and np.isfinite(end)) or end <= start:
                raise TabularError(f"第 {i + 1} 個時間區間的結束必須晚於開始（{start:g}～{end:g} 小時）",
                                   code="invalid_window_spec", detail={"field": "windows", "index": i})
            if abs(start) > MAX_HOURS or abs(end) > MAX_HOURS:
                raise TabularError(f"時間區間不可超過 ±{MAX_HOURS} 小時", code="invalid_window_spec",
                                   detail={"field": "windows", "index": i})
            windows.append(Window(start, end))
        windows = list(dict.fromkeys(windows))
        if len(windows) > MAX_WINDOWS:
            raise TabularError(f"時間區間最多 {MAX_WINDOWS} 個", code="invalid_window_spec", detail={"field": "windows"})

        aggregations = names("aggregations")
        if not aggregations:
            raise TabularError("請至少選一種統計量", code="invalid_window_spec", detail={"field": "aggregations"})
        unknown = [a for a in aggregations if a not in AGGREGATIONS]
        if unknown:
            raise TabularError(f"不支援的統計量：{'、'.join(unknown)}（可用：{'、'.join(AGGREGATIONS)}）",
                               code="invalid_window_spec", detail={"field": "aggregations", "unknown": unknown})

        item_column, value_column = text("item_column", False), text("value_column", False)
        value_columns = names("value_columns")
        long_layout = item_column is not None or value_column is not None
        if long_layout and value_columns:
            raise TabularError("長格式（項目欄＋數值欄）與寬格式（多個數值欄）只能擇一",
                               code="invalid_window_spec", detail={"field": "value_columns"})
        if long_layout and (item_column is None or value_column is None):
            raise TabularError("長格式需要同時指定項目欄與數值欄", code="invalid_window_spec",
                               detail={"field": "item_column" if item_column is None else "value_column"})
        if not long_layout and not value_columns:
            raise TabularError("請指定項目欄與數值欄，或要彙總的數值欄位", code="invalid_window_spec",
                               detail={"field": "value_columns"})
        items = names("items")
        if long_layout and not items:
            raise TabularError("請至少選一個項目", code="invalid_window_spec", detail={"field": "items"})
        n_items = len(items) if long_layout else len(value_columns)
        if n_items > MAX_ITEMS:
            raise TabularError(f"項目最多 {MAX_ITEMS} 個", code="invalid_window_spec", detail={"field": "items"})
        n_features = n_items * len(windows) * len(aggregations)
        if n_features > MAX_FEATURES:
            raise TabularError(f"會產生 {n_features} 個特徵欄位，超過上限 {MAX_FEATURES}；請減少項目、區間或統計量",
                               code="too_many_features", detail={"features": n_features, "max": MAX_FEATURES})

        return cls(anchor_key=text("anchor_key"), anchor_time=text("anchor_time"), event_key=text("event_key"),
                   event_time=text("event_time"), windows=tuple(windows), aggregations=aggregations,
                   item_column=item_column, value_column=value_column, items=items if long_layout else (),
                   value_columns=value_columns, keep_columns=names("keep_columns"))

    def to_dict(self) -> dict[str, Any]:
        return {
            "anchor_key": self.anchor_key, "anchor_time": self.anchor_time,
            "event_key": self.event_key, "event_time": self.event_time,
            "windows": [{"start": w.start, "end": w.end} for w in self.windows],
            "aggregations": list(self.aggregations), "item_column": self.item_column,
            "value_column": self.value_column, "items": list(self.items),
            "value_columns": list(self.value_columns), "keep_columns": list(self.keep_columns),
        }

    @property
    def long_layout(self) -> bool:
        return self.item_column is not None


def parse_times(values: pd.Series) -> pd.Series:
    """ISO 8601 text (or date/datetime objects) -> naive Taiwan local time; unparseable -> NaT."""
    text = values.astype("string").str.strip()
    text = text.where(text.str.len() > 0)
    has_zone = text.str.contains(_TZ_SUFFIX, na=False)
    stamped = text.where(has_zone, text + LOCAL_OFFSET)
    # 只有日期（YYYY-MM-DD）的值加上 +08:00 會解析失敗，先補成當天 00:00
    date_only = text.str.fullmatch(r"\d{4}-\d{2}-\d{2}", na=False)
    stamped = stamped.where(~date_only, text + "T00:00:00" + LOCAL_OFFSET)
    parsed = pd.to_datetime(stamped, errors="coerce", utc=True, format="ISO8601")
    return parsed.dt.tz_convert("Asia/Taipei").dt.tz_localize(None)


def feature_name(item: str, aggregation: str, window: Window) -> str:
    safe = _SAFE.sub("_", str(item)).strip("_") or "item"
    return f"{safe}_{aggregation}_{window.label}"


def _keys(series: pd.Series) -> pd.Series:
    out = series.astype("string").str.strip()
    return out.where(out.str.len() > 0)


def aggregate(anchors: pd.DataFrame, events: pd.DataFrame, spec: WindowSpec) -> tuple[pd.DataFrame, dict[str, Any]]:
    """Return (one row per anchor with feature columns, report)."""
    anchors, events = anchors.reset_index(drop=True), events.reset_index(drop=True)
    require_columns(anchors, [spec.anchor_key, spec.anchor_time, *spec.keep_columns])
    value_columns = [spec.value_column] if spec.long_layout else list(spec.value_columns)
    require_columns(events, [spec.event_key, spec.event_time, *([spec.item_column] if spec.long_layout else []),
                             *value_columns])
    clash = [c for c in spec.keep_columns if c in (spec.anchor_key, spec.anchor_time)]
    if clash:
        raise TabularError(f"保留欄位不需要再選鍵值或起點欄位：{'、'.join(clash)}", code="invalid_window_spec",
                           detail={"field": "keep_columns"})

    base = pd.DataFrame({"key": _keys(anchors[spec.anchor_key]), "t0": parse_times(anchors[spec.anchor_time])})
    missing_key = int(base["key"].isna().sum())
    dupes = base["key"][base["key"].notna() & base["key"].duplicated(keep=False)].unique().tolist()
    if dupes:
        shown = "、".join(str(d) for d in dupes[:5]) + ("等" if len(dupes) > 5 else "")
        raise TabularError(f"起點資料集的 {spec.anchor_key} 有重複值（{shown}），每個鍵值只能有一列",
                           code="duplicate_anchor_keys", detail={"column": spec.anchor_key, "values": dupes[:20]})
    bad_anchor_time = int((base["key"].notna() & base["t0"].isna()).sum())

    # 事件轉成 key、時間、項目、數值四欄的長表
    ev = pd.DataFrame({"key": _keys(events[spec.event_key]), "t": parse_times(events[spec.event_time]),
                       "order": np.arange(len(events))})
    if spec.long_layout:
        item_text = events[spec.item_column].astype("string").str.strip()
        long_rows = ev.assign(item=item_text, raw=events[spec.value_column])
        long_rows = long_rows[long_rows["item"].isin(spec.items)]
        items = list(spec.items)
    else:
        long_rows = pd.concat([ev.assign(item=c, raw=events[c]) for c in value_columns], ignore_index=True)
        items = value_columns
    selected = len(long_rows)
    long_rows = long_rows.assign(value=pd.to_numeric(long_rows["raw"], errors="coerce"))
    raw_missing = long_rows["raw"].isna() | (long_rows["raw"].astype("string").str.strip() == "")
    non_numeric = int((long_rows["value"].isna() & ~raw_missing).sum())
    bad_event_time = int(long_rows["t"].isna().sum())
    long_rows = long_rows[long_rows["value"].notna() & long_rows["t"].notna() & long_rows["key"].notna()]

    anchored = long_rows.merge(base.dropna(subset=["key"]), on="key", how="left")
    unmatched = int(anchored["t0"].isna().sum())
    anchored = anchored[anchored["t0"].notna()]
    anchored = anchored.assign(offset=(anchored["t"] - anchored["t0"]).dt.total_seconds() / 3600)
    anchored = anchored.sort_values(["key", "item", "t", "order"], kind="mergesort")

    out = pd.DataFrame({spec.anchor_key: anchors[spec.anchor_key].to_numpy(),
                        spec.anchor_time: anchors[spec.anchor_time].to_numpy()})
    for c in spec.keep_columns:
        out[c] = anchors[c].to_numpy()
    reserved = set(out.columns)
    keys = base["key"]
    in_any_window = pd.Series(False, index=anchored.index)
    features: list[dict[str, Any]] = []
    columns: dict[str, pd.Series] = {}
    for item in items:
        rows = anchored[anchored["item"] == item]
        for window in spec.windows:
            inside = (rows["offset"] >= window.start) & (rows["offset"] < window.end)
            in_any_window.loc[rows.index[inside]] = True
            grouped = rows[inside].groupby("key", sort=False)["value"]
            for agg in spec.aggregations:
                name = feature_name(item, agg, window)
                if name in reserved or name in columns:
                    raise TabularError(f"特徵欄名「{name}」與其他欄位重複，請調整項目名稱或保留欄位",
                                       code="duplicate_feature_name", detail={"column": name})
                if agg == "std":
                    result = grouped.std(ddof=1)
                else:
                    result = grouped.agg(agg)
                series = keys.map(result)
                if agg == "count":
                    series = series.fillna(0).astype("int64")
                columns[name] = series
                features.append({"name": name, "item": str(item), "aggregation": agg,
                                 "window": {"start": window.start, "end": window.end},
                                 "missing": int(series.isna().sum())})
    out = pd.concat([out, pd.DataFrame(columns, index=out.index)], axis=1) if columns else out

    report = {
        "anchors": int(len(anchors)),
        "anchors_missing_key": missing_key,
        "anchors_bad_time": bad_anchor_time,
        "events": int(len(events)),
        "events_selected": int(selected),
        "events_used": int(in_any_window.sum()),
        "events_non_numeric": non_numeric,
        "events_bad_time": bad_event_time,
        "events_unmatched_key": unmatched,
        "events_outside_windows": int((~in_any_window).sum()),
        "items_without_events": [str(i) for i in items if not (anchored["item"] == i).any()],
        "features": features,
    }
    return out, to_jsonable(report)
