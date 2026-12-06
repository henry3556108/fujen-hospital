"""訓練失敗時給使用者看的訊息：只顯示繁體中文原因，Python 堆疊放在技術細節（2026-10-03 使用性測試）。"""
from trainer.runner import DETAILS, clip, failure_message

LOG = """Traceback (most recent call last):
  File "/work/template/runtime.py", line 131, in main
    card = train(config, Path(args.data), out)
  File "/work/template/tabularkit.py", line 44, in feature_matrix
    raise TabularError(f"...")
tabular.errors.TabularError: 前處理後找不到特徵欄位：smoker_current
"""


def test_reason_comes_first_and_stack_goes_to_details():
    message = failure_message(1, LOG)
    reason, details = message.split(DETAILS)
    assert reason == "前處理後找不到特徵欄位：smoker_current"
    assert "Traceback" in details and "訓練程式以 1 結束" in details


def test_unknown_errors_and_timeouts_still_explain_in_chinese():
    assert failure_message(1, "segfault").startswith("訓練程式發生錯誤")
    assert failure_message(124, "\n訓練超過時限 60 秒").startswith("訓練超過時限")


def test_long_messages_keep_the_reason():
    message = failure_message(1, "x\n" * 2000 + "ValueError: 訓練資料的目標欄位只有一種類別")
    clipped = clip(message)
    assert len(clipped) <= 1000 and clipped.startswith("訓練資料的目標欄位只有一種類別" + DETAILS)


def test_killed_by_the_system_explains_memory():
    """訓練程式被 SIGKILL（多半是超過記憶體上限）：原因寫明記憶體不足與怎麼辦。"""
    assert failure_message(-9, "Epoch 1/20").startswith("記憶體不足")


def test_bundle_is_streamed_to_disk_and_removed(tmp_path):
    """資料包先串流寫到磁碟再解開，解開後刪除暫存檔；沒有串流的替身仍用 bytes。"""
    import io
    import tarfile

    from trainer.runner import fetch_bundle

    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        data = b'{"kind": "fake"}'
        info = tarfile.TarInfo("config.json")
        info.size = len(data)
        archive.addfile(info, io.BytesIO(data))
    payload = buffer.getvalue()

    class Streaming:
        def bundle_to(self, path):
            path.write_bytes(payload)

    class Plain:
        def bundle(self):
            return payload

    for io_, name in ((Streaming(), "s"), (Plain(), "p")):
        work = tmp_path / name
        work.mkdir()
        fetch_bundle(io_, work)
        assert (work / "config.json").read_bytes() == data and not (work / ".bundle.tar").exists()
