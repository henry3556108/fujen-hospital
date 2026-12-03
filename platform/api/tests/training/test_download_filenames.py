"""招標六／七：下載檔名保留中文（RFC 5987 filename*=UTF-8''…），並保留只含英數字的 filename 備用名稱。"""
import re
from urllib.parse import unquote

import pytest

from app.training.router import content_disposition
from conftest_training import ok, setting_body


def disposition_name(header: str) -> str:
    """照瀏覽器的規則取檔名：有 filename* 先用 filename*。"""
    star = re.search(r"filename\*=UTF-8''([^;]+)", header)
    return unquote(star.group(1)) if star else re.search(r'filename="([^"]+)"', header).group(1)


@pytest.mark.parametrize("filename,fallback", [
    ("肺結節分類.h5", "download.h5"),
    ("ZZ 測試-run36.h5", "ZZ--run36.h5"),
    ("training-run-3-report.html", "training-run-3-report.html"),
    ("糖尿病-flow-20261203.zip", "flow-20261203.zip"),
    ("無副檔名", "download"),
])
def test_content_disposition_keeps_chinese_and_ascii_fallback(filename, fallback):
    header = content_disposition(filename)
    assert header.startswith("attachment; ")
    assert f'filename="{fallback}"' in header
    assert disposition_name(header) == filename
    header.encode("latin-1")    # HTTP 標頭只能是 ISO-8859-1


def test_downloads_keep_the_chinese_setting_and_model_names(client, pi, project, table):
    setting = ok(client.post(f"/api/projects/{project.id}/training/settings", headers=pi,
                             json=setting_body("tabular_classification", dataset_id=table, name="糖尿病 分類")), 201)
    response = client.get(f"/api/projects/{project.id}/training/settings/{setting['id']}/stages/train/export",
                          headers=pi)
    assert response.status_code == 200
    assert disposition_name(response.headers["content-disposition"]) == "糖尿病-分類-train.zip"
    assert 'filename="train.zip"' in response.headers["content-disposition"]


def test_flow_package_requirements_pin_public_versions(monkeypatch):
    """招標七：專案包 requirements.txt 的版本取自模型卡；映像的本地建置標記（+nv25.2）不在 PyPI 上，改釘公開版本。"""
    from types import SimpleNamespace

    from app.training import flow

    card = {"libraries": {"python": "3.12.3", "numpy": "1.26.4+nv25.2", "keras": "3.15.1"}}
    monkeypatch.setattr(flow, "latest_run", lambda session, setting, succeeded: SimpleNamespace(id=1))
    session = SimpleNamespace(scalar=lambda query: SimpleNamespace(card=card))
    lines = flow._requirements(session, SimpleNamespace(kind="image_classification")).decode().splitlines()
    assert "numpy==1.26.4" in lines and "keras==3.15.1" in lines
    assert not any("+" in line or line.startswith("python") for line in lines)
