"""批次自動影像標注的處理鎖（PostgreSQL advisory lock）一定要在同一條連線上取鎖與解鎖。

舊寫法用 Session 取鎖後 commit，連線被還回連線池，解鎖跑在別條連線上解不掉；鎖留在池裡的閒置連線，
背景執行緒之後拿不到鎖，新批次永遠停在「等待中」（2026-12-07 正式機批次 #6）。

執行：TEST_POSTGRES_URL=postgresql+psycopg://postgres:test@127.0.0.1:55432/postgres uv run pytest tests/labeling/test_label_autolabel_batch_lock_pg.py
"""
import os
from types import SimpleNamespace

import pytest
from sqlalchemy import text

from app.db import make_engine, make_sessionmaker
from app.labeling import batch as autolabel_batch
from app.labeling.autolabel import InMemoryAutolabel
from app.models import Base

PG_URL = os.environ.get("TEST_POSTGRES_URL")
pytestmark = pytest.mark.skipif(not PG_URL, reason="需要 TEST_POSTGRES_URL（PostgreSQL）")


@pytest.fixture
def state():
    engine = make_engine(PG_URL)
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    yield SimpleNamespace(sessionmaker=make_sessionmaker(engine), autolabel=InMemoryAutolabel(), engine=engine)
    Base.metadata.drop_all(engine)
    engine.dispose()


def _advisory_locks(engine) -> int:
    with engine.connect() as c:
        return c.execute(text("SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND objid = :k"),
                         {"k": autolabel_batch.LOCK_KEY}).scalar()


def _warm_pool(engine, n: int) -> None:
    """連線池裡先放幾條閒置連線，重現正式機（請求會輪流借用池裡的連線）。"""
    conns = [engine.connect() for _ in range(n)]
    for c in conns:
        c.execute(text("SELECT 1"))
    for c in conns:
        c.close()


def test_lock_is_released_after_each_run(state):
    _warm_pool(state.engine, 3)
    for _ in range(5):
        assert autolabel_batch.run_pending(state) == 0
        assert _advisory_locks(state.engine) == 0
    # 另一個程序（另一條連線）也拿得到鎖
    with state.engine.connect() as other:
        assert other.execute(text("SELECT pg_try_advisory_lock(:k)"), {"k": autolabel_batch.LOCK_KEY}).scalar()
        other.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": autolabel_batch.LOCK_KEY})


def test_lock_is_released_while_other_requests_borrow_pool_connections(state, monkeypatch):
    """處理期間網頁請求（例如每 2 秒查進度）會借走池裡的連線；解鎖仍要解得掉。"""
    _warm_pool(state.engine, 3)
    held = []
    original = autolabel_batch._recover

    def busy_recover(session):
        conn = state.engine.connect()      # 模擬同時進來的請求借走一條連線
        conn.execute(text("SELECT 1"))
        held.append(conn)
        return original(session)

    monkeypatch.setattr(autolabel_batch, "_recover", busy_recover)
    for _ in range(3):
        autolabel_batch.run_pending(state)
        assert _advisory_locks(state.engine) == 0
    for c in held:
        c.close()


def test_run_returns_zero_while_another_process_holds_the_lock(state):
    with state.engine.connect() as other:
        other.execute(text("SELECT pg_advisory_lock(:k)"), {"k": autolabel_batch.LOCK_KEY})
        assert autolabel_batch.run_pending(state) == 0
        other.execute(text("SELECT pg_advisory_unlock(:k)"), {"k": autolabel_batch.LOCK_KEY})
    assert _advisory_locks(state.engine) == 0
