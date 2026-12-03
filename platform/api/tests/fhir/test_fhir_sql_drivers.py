"""SQL 來源的資料庫種類：PostgreSQL、MySQL／MariaDB、SQL Server、Oracle（院方介接需求單第六節）。

單元測試檢查連線字串與種類的對應、只用平台內建驅動、資料庫端唯讀交易；
實機測試在設了 FHIR_SQL_TEST_<種類> 環境變數（測試資料庫的連線字串）時才跑，例如用 docker 起 mysql、mssql：
    FHIR_SQL_TEST_MYSQL=mysql://root:pw@127.0.0.1:13306/his uv run pytest tests/fhir/test_fhir_sql_drivers.py
"""
import os
import sqlite3

import pytest

from app.fhir import sources
from app.fhir.sources import DB_TYPES, SourceError, db_type_of, read_records, sql_url, validate_config

Q = "SELECT 1 AS one"


@pytest.mark.parametrize("db_type, dsn, expected", [
    ("postgresql", "postgresql://u:p@h:5432/his", "postgresql+psycopg"),
    ("postgresql", "postgresql+psycopg://u:p@h/his", "postgresql+psycopg"),
    ("mysql", "mysql://u:p@h:3306/his", "mysql+pymysql"),
    ("mysql", "mariadb://u:p@h:3306/his", "mariadb+pymysql"),
    ("mysql", "mysql+pymysql://u:p@h/his?charset=utf8mb4", "mysql+pymysql"),
    ("mssql", "mssql://u:p@h:1433/HISDB", "mssql+pymssql"),
    ("oracle", "oracle://u:p@h:1521/?service_name=ORCLPDB1", "oracle+oracledb"),
    ("sqlite", "sqlite:///his.db", "sqlite+pysqlite"),
])
def test_dsn_is_normalized_to_the_built_in_driver(db_type, dsn, expected):
    got_type, url = sql_url({"db_type": db_type, "dsn": dsn})
    assert got_type == db_type
    assert url.drivername == expected
    assert not validate_config("sql", {"db_type": db_type, "dsn": dsn, "query": Q}, None)


def test_old_sources_without_db_type_are_inferred_from_the_dsn():
    assert db_type_of({"dsn": "postgresql+psycopg://u:p@h/his"}) == "postgresql"
    assert db_type_of({"dsn": "mssql+pymssql://u:p@h/his"}) == "mssql"
    assert db_type_of({"dsn": "sqlite://"}) == "sqlite"
    assert not validate_config("sql", {"dsn": "sqlite://", "query": Q}, None)


@pytest.mark.parametrize("config, expected", [
    ({"db_type": "mysql", "dsn": "postgresql://u:p@h/his"}, "不符"),
    ({"db_type": "mssql", "dsn": "mssql+pyodbc://u:p@h/his"}, "內建的驅動"),
    ({"db_type": "mysql", "dsn": "mysql+mysqldb://u:p@h/his"}, "內建的驅動"),
    ({"db_type": "db2", "dsn": "db2://u:p@h/his"}, "資料庫種類"),
    ({"dsn": "firebird://u:p@h/his"}, "資料庫種類"),
    ({"db_type": "mysql", "dsn": "not a url"}, "格式錯誤"),
])
def test_wrong_type_or_foreign_driver_is_rejected(config, expected):
    problems = validate_config("sql", {**config, "query": Q}, None)
    assert problems and expected in problems[0]
    with pytest.raises(SourceError):
        read_records("sql", {**config, "query": Q}, None)


def test_errors_never_echo_the_password():
    for db_type, dsn in [("mysql", "mysql://u:Sup3r-Secret@127.0.0.1:1/his"),
                         ("mssql", "mssql://u:Sup3r-Secret@127.0.0.1:1/his"),
                         ("oracle", "oracle://u:Sup3r-Secret@127.0.0.1:1/?service_name=x"),
                         ("mysql", "postgresql://u:Sup3r-Secret@h/his")]:
        with pytest.raises(SourceError) as exc:
            read_records("sql", {"db_type": db_type, "dsn": dsn, "query": Q}, None)
        assert "Sup3r-Secret" not in exc.value.message


def test_database_side_read_only_transaction(tmp_path, monkeypatch):
    """就算關鍵字檢查漏掉，資料庫端的唯讀交易也擋得住寫入（以 SQLite 的 query_only 驗證這條路有執行）。"""
    db = tmp_path / "his.db"
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE t (a INTEGER)")
        conn.execute("INSERT INTO t VALUES (1)")
    config = {"db_type": "sqlite", "dsn": f"sqlite:///{db}", "query": "SELECT a FROM t"}
    assert read_records("sql", config, None) == [{"a": 1}]
    monkeypatch.setattr(sources, "_query_problems", lambda q: [])   # 模擬關鍵字檢查被繞過
    with pytest.raises(SourceError):
        read_records("sql", {**config, "query": "INSERT INTO t VALUES (2)"}, None)
    with sqlite3.connect(db) as conn:
        assert conn.execute("SELECT count(*) FROM t").fetchone()[0] == 1


def test_every_type_has_a_label_and_driver():
    for spec in DB_TYPES.values():
        assert spec["label"] and spec["drivers"] and spec["backends"]


# ---------- 實機：docker 起的測試資料庫 ----------

LIVE = {
    "mysql": ("FHIR_SQL_TEST_MYSQL", "CREATE TABLE patients (patient_id VARCHAR(16), family_name VARCHAR(32), "
              "birth_date DATE)", "INSERT INTO patients VALUES ('P1', '王', '1980-01-02'), ('P2', '林', '1990-03-04')"),
    "mssql": ("FHIR_SQL_TEST_MSSQL", "CREATE TABLE patients (patient_id NVARCHAR(16), family_name NVARCHAR(32), "
              "birth_date DATE)", "INSERT INTO patients VALUES ('P1', N'王', '1980-01-02'), ('P2', N'林', '1990-03-04')"),
    "oracle": ("FHIR_SQL_TEST_ORACLE", "CREATE TABLE patients (patient_id VARCHAR2(16), family_name NVARCHAR2(32), "
               "birth_date DATE)", "INSERT ALL INTO patients VALUES ('P1', '王', DATE '1980-01-02') "
               "INTO patients VALUES ('P2', '林', DATE '1990-03-04') SELECT 1 FROM dual"),
}


@pytest.mark.parametrize("db_type", sorted(LIVE))
def test_live_database(db_type):
    env, create, insert = LIVE[db_type]
    dsn = os.environ.get(env)
    if not dsn:
        pytest.skip(f"設 {env} 才跑實機測試")
    from sqlalchemy import create_engine, text
    _, url = sql_url({"db_type": db_type, "dsn": dsn})
    engine = create_engine(url)
    with engine.begin() as conn:
        try:
            conn.execute(text("DROP TABLE patients"))
        except Exception:
            pass
    with engine.begin() as conn:
        conn.execute(text(create))
        conn.execute(text(insert))
    engine.dispose()
    if db_type == "oracle":   # Oracle 的唯讀交易讀剛建好的表會回 ORA-01466（DDL 時間精度），等幾秒
        import time
        time.sleep(5)
    config = {"db_type": db_type, "dsn": dsn,
              "query": "SELECT patient_id, family_name, birth_date FROM patients ORDER BY patient_id"}
    assert not validate_config("sql", config, None)
    rows = read_records("sql", config, None)
    assert [(r["patient_id"], r["family_name"]) for r in rows] == [("P1", "王"), ("P2", "林")]
    assert str(rows[0]["birth_date"])[:10] == "1980-01-02"
    # 資料庫端唯讀（SQL Server 沒有唯讀交易，靠唯讀帳號，這裡不測）
    if db_type != "mssql":
        sources_query = sources._query_problems
        try:
            sources._query_problems = lambda q: []
            with pytest.raises(SourceError):
                read_records("sql", {**config, "query": "DELETE FROM patients"}, None)
        finally:
            sources._query_problems = sources_query
        assert len(read_records("sql", config, None)) == 2
