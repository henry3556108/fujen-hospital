"""四種來源讀成記錄（list[dict]）：sql、csv、hl7v2、json。讀取失敗或內容不合格一律整批拒絕。"""
import csv
import io
import json
import re

from sqlalchemy import create_engine, text
from sqlalchemy.engine import URL, make_url
from sqlalchemy.exc import ArgumentError, SQLAlchemyError

from app.fhir import hl7v2

KINDS = ("sql", "csv", "hl7v2", "json")

# SQL 來源可連的資料庫種類。只載入這裡列的驅動（連線字串不能指定其他 SQLAlchemy 方言）；
# 連線字串只寫種類（例如 mysql://）時自動換成平台內建的驅動。sqlite 只給測試與示範用。
DB_TYPES: dict[str, dict] = {
    "postgresql": {"label": "PostgreSQL", "backends": ("postgresql",), "drivers": ("psycopg",),
                   "connect_args": {"connect_timeout": 10}, "read_only": "SET TRANSACTION READ ONLY"},
    "mysql": {"label": "MySQL／MariaDB", "backends": ("mysql", "mariadb"), "drivers": ("pymysql",),
              "connect_args": {"connect_timeout": 10, "read_timeout": 600},
              "read_only": "SET TRANSACTION READ ONLY"},   # 套用到接下來的交易（就是這次查詢）
    "mssql": {"label": "SQL Server", "backends": ("mssql",), "drivers": ("pymssql",),
              "connect_args": {"login_timeout": 10, "timeout": 600}, "read_only": None},   # 沒有唯讀交易，靠唯讀帳號
    "oracle": {"label": "Oracle", "backends": ("oracle",), "drivers": ("oracledb",),
               "connect_args": {"tcp_connect_timeout": 10}, "read_only": "SET TRANSACTION READ ONLY"},
    "sqlite": {"label": "SQLite（測試用）", "backends": ("sqlite",), "drivers": ("pysqlite",),
               "connect_args": {}, "read_only": "PRAGMA query_only = ON"},
}
_WRITE_KEYWORDS = re.compile(
    r"\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|call|merge|attach|pragma|vacuum)\b",
    re.IGNORECASE)


class SourceError(Exception):
    """來源無法讀取或內容不合格。items 為逐筆原因（HL7 V2 用）。"""

    def __init__(self, message: str, items: list[dict] | None = None):
        super().__init__(message)
        self.message = message
        self.items = items or []


def validate_config(kind: str, config: dict, content: str | None) -> list[str]:
    if kind not in KINDS:
        return [f"kind 必須是 {'、'.join(KINDS)} 之一"]
    if kind == "sql":
        problems = []
        if not config.get("dsn"):
            problems.append("sql 來源需要 config.dsn")
        else:
            try:
                sql_url(config)
            except SourceError as exc:
                problems.append(exc.message)
        problems.extend(_query_problems(config.get("query") or ""))
        return problems
    if content is None or not content.strip():
        return [f"{kind} 來源需要 content"]
    return []


def _query_problems(query: str) -> list[str]:
    stripped = query.strip().rstrip(";").strip()
    if not stripped:
        return ["sql 來源需要 config.query"]
    if ";" in stripped:
        return ["query 只能有一個陳述式"]
    if not re.match(r"^(select|with)\b", stripped, re.IGNORECASE) or _WRITE_KEYWORDS.search(stripped):
        return ["query 只能是唯讀的 SELECT"]
    return []


def read_records(kind: str, config: dict, content: str | None) -> list[dict]:
    if kind == "sql":
        return _read_sql(config)
    if kind == "csv":
        return _read_csv(content or "")
    if kind == "json":
        return _read_json(content or "", config)
    if kind == "hl7v2":
        return _read_hl7(content or "")
    raise SourceError(f"不支援的來源類型 {kind}")


def db_type_of(config: dict) -> str | None:
    """來源的資料庫種類：config.db_type；舊來源沒有這個欄位時由連線字串判斷。"""
    if config.get("db_type"):
        return str(config["db_type"])
    try:
        backend = make_url(str(config.get("dsn") or "")).get_backend_name()
    except ArgumentError:
        return None
    return next((name for name, spec in DB_TYPES.items() if backend in spec["backends"]), None)


def sql_url(config: dict) -> tuple[str, URL]:
    """檢查連線字串與資料庫種類相符、驅動在允許清單內；回傳（種類, 要連線的 URL）。錯誤訊息不含連線字串。"""
    try:
        url = make_url(str(config.get("dsn") or ""))
    except ArgumentError:
        raise SourceError("連線字串格式錯誤（例如 mysql://帳號:密碼@主機:3306/資料庫）")
    db_type = config.get("db_type") or db_type_of(config)
    if db_type not in DB_TYPES:
        names = "、".join(spec["label"] for spec in DB_TYPES.values())
        raise SourceError(f"資料庫種類必須是 {names} 之一")
    spec = DB_TYPES[db_type]
    backend = url.get_backend_name()
    if backend not in spec["backends"]:
        raise SourceError(f"連線字串的資料庫種類（{backend}）與選擇的「{spec['label']}」不符")
    driver = url.get_driver_name() if "+" in url.drivername else spec["drivers"][0]
    if driver not in spec["drivers"]:
        raise SourceError(f"{spec['label']} 只能使用平台內建的驅動（{backend}+{spec['drivers'][0]}）")
    url = url.set(drivername=f"{backend}+{driver}")
    if config.get("password"):   # 密碼另以獨立欄位提供（畫面 type=password），優先於連線字串內的密碼
        url = url.set(password=str(config["password"]))
    return db_type, url


def _read_sql(config: dict) -> list[dict]:
    problems = _query_problems(config.get("query") or "")
    if problems:
        raise SourceError(problems[0])
    db_type, url = sql_url(config)
    spec = DB_TYPES[db_type]
    query = config["query"].strip().rstrip(";")
    try:
        if db_type == "oracle":
            import oracledb
            oracledb.defaults.fetch_lobs = False   # CLOB 直接讀成字串
        engine = create_engine(url, connect_args=spec["connect_args"])
        try:
            with engine.connect() as conn:
                if spec["read_only"]:   # 第二道防線：資料庫端也設成唯讀交易（第一道是只接受 SELECT）
                    conn.execute(text(spec["read_only"]))
                rows = conn.execute(text(query)).mappings().all()
                conn.rollback()
        finally:
            engine.dispose()
    except SQLAlchemyError as exc:
        # 不回傳驅動的原始訊息：裡面可能有連線字串
        raise SourceError(f"SQL 來源讀取失敗（{type(exc).__name__}）")
    except Exception as exc:  # 連線字串格式錯誤、缺驅動
        raise SourceError(f"SQL 來源設定錯誤（{type(exc).__name__}）")
    return [dict(r) for r in rows]


def _read_csv(content: str) -> list[dict]:
    reader = csv.DictReader(io.StringIO(content.lstrip("﻿")))
    if not reader.fieldnames:
        raise SourceError("CSV 沒有標頭列")
    rows = []
    for number, row in enumerate(reader, start=2):
        if None in row or any(v is None for v in row.values()):
            raise SourceError(f"CSV 第 {number} 列的欄位數與標頭不符")
        rows.append(row)
    return rows


def _read_json(content: str, config: dict) -> list[dict]:
    try:
        rows = [json.loads(line) for line in content.splitlines() if line.strip()] \
            if config.get("format") == "jsonl" else json.loads(content)
    except json.JSONDecodeError as exc:
        raise SourceError(f"JSON 解析失敗：第 {exc.lineno} 行")
    for name in filter(None, (config.get("records_path") or "").split(".")):
        if not isinstance(rows, dict) or name not in rows:
            raise SourceError(f"JSON 內找不到 records_path {config['records_path']}")
        rows = rows[name]
    if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
        raise SourceError("JSON 來源必須是物件陣列")
    return rows


def _read_hl7(content: str) -> list[dict]:
    records, rejected = [], []
    for index, message in enumerate(hl7v2.split_messages(content)):
        try:
            records.append(hl7v2.to_record(message))
        except hl7v2.Hl7Rejected as exc:
            rejected.append({"index": index, "control_id": exc.control_id, "reasons": exc.reasons})
    if rejected:
        raise SourceError(f"{len(rejected)} 則 HL7 V2 訊息不合格，整批不寫入", rejected)
    return records
