"""資料遷移輔助程式（主機端 python3 執行；只用標準函式庫）。

export-from-k8s.sh 與 import-to-compose.sh 呼叫，不直接給使用者用：
  pgcounts                     讀 stdin 的 pg_restore --data-only 輸出（SQL），印出每個資料表的筆數（JSON）
  count-sql <counts.json>      依筆數清單產生 count(*) 查詢（匯入端核對用）
  compare-counts <expected.json> <actual.tsv> [--skip t1,t2] [--at-least]
                               比對筆數；actual 是 psql -At 的「資料表|筆數」輸出
  sqlite-check <tar> <kind>    解出 tar 內的 SQLite（orthanc 的 index、mlflow 的 mlflow.db），integrity_check 並統計
  tar-summary <tar>            tar 內檔案數與總位元組
  s3-verify <tar>              逐一核對物件 tar 的 sha256 與 _index.jsonl，輸出統計
  s3-index <tar>               印出物件 tar 內的 _index.jsonl
  db-keys <data.sql> <s3-index.jsonl>
                               資料庫內引用的物件鍵（projects/...）是否都在物件清單中（抽查）
  json-merge <out.json> k=v|k=@file.json ...   組 manifest
  kc-has-admin <帳號>           stdin 為 keycloak 的 realm、user_entity 資料：master realm 有這個帳號才回 0
  manifest-get <manifest.json> <path>   讀 manifest 的值（以點分隔）
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import sqlite3
import sys
import tarfile
import tempfile

COPY_RE = re.compile(r'^COPY ([^ ]+) \(')


def cmd_pgcounts() -> int:
    counts: dict[str, int] = {}
    table = None
    n = 0
    for raw in sys.stdin.buffer:
        if table is None:
            if raw.startswith(b"COPY "):
                m = COPY_RE.match(raw.decode("utf-8", "replace"))
                if m:
                    table, n = m.group(1), 0
            continue
        if raw.rstrip(b"\n") == b"\\.":
            counts[table] = counts.get(table, 0) + n
            table = None
            continue
        n += 1
    json.dump(dict(sorted(counts.items())), sys.stdout, ensure_ascii=False, indent=1)
    print()
    return 0


def _quote_ident(qualified: str) -> str:
    # pg_restore 輸出的名稱已是 schema.table（必要時帶雙引號）：原樣使用
    return qualified


def cmd_count_sql(path: str) -> int:
    counts = json.load(open(path, encoding="utf-8"))
    parts = [f"select {_sql_literal(t)}, count(*) from {_quote_ident(t)}" for t in counts]
    print(" union all\n".join(parts) + ";" if parts else "select 1 where false;")
    return 0


def _sql_literal(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def cmd_compare_counts(expected_path: str, actual_path: str, *opts: str) -> int:
    skip: set[str] = set()
    at_least = False
    it = iter(opts)
    for o in it:
        if o == "--skip":
            skip = {s for s in next(it).split(",") if s}
        elif o == "--at-least":
            at_least = True
    expected = json.load(open(expected_path, encoding="utf-8"))
    actual: dict[str, int] = {}
    for line in open(actual_path, encoding="utf-8"):
        line = line.rstrip("\n")
        if "|" in line:
            k, v = line.rsplit("|", 1)
            actual[k] = int(v)
    bad = []
    for t, n in expected.items():
        if t in skip or t.split(".")[-1] in skip:
            continue
        got = actual.get(t)
        ok = got is not None and (got >= n if at_least else got == n)
        if not ok:
            bad.append(f"{t}：應為 {n}，實際 {got if got is not None else '（沒有這個表）'}")
    total = sum(v for k, v in expected.items() if k not in skip and k.split(".")[-1] not in skip)
    print(json.dumps({"tables": len(expected), "rows": total, "mismatch": bad}, ensure_ascii=False))
    return 1 if bad else 0


def cmd_tar_summary(path: str) -> int:
    files = size = 0
    with tarfile.open(path, "r|*") as tf:
        for m in tf:
            if m.isfile():
                files += 1
                size += m.size
    print(json.dumps({"files": files, "bytes": size}))
    return 0


def cmd_sqlite_check(path: str, kind: str) -> int:
    want = {"orthanc": ("index", "index-wal", "index-shm"), "mlflow": ("mlflow.db", "mlflow.db-wal", "mlflow.db-journal")}[kind]
    names: set[str] = set()
    out: dict = {}
    with tempfile.TemporaryDirectory() as tmp, tarfile.open(path, "r|*") as tf:
        for m in tf:
            name = m.name[2:] if m.name.startswith("./") else m.name
            if m.isfile():
                names.add(name)
            if m.isfile() and name in want[:2]:
                src = tf.extractfile(m)
                with open(os.path.join(tmp, name), "wb") as f:
                    while chunk := src.read(1 << 20):
                        f.write(chunk)
        db = os.path.join(tmp, want[0])
        if not os.path.exists(db):
            print(json.dumps({"error": f"tar 內沒有 {want[0]}"}, ensure_ascii=False))
            return 1
        con = sqlite3.connect(db)
        out["integrity"] = con.execute("pragma integrity_check").fetchone()[0]
        if kind == "orthanc":
            types = dict(con.execute("select resourceType, count(*) from Resources group by 1").fetchall())
            # Orthanc 的 ResourceType：1 病人、2 研究、3 系列、4 影像
            out.update(patients=types.get(1, 0), studies=types.get(2, 0), series=types.get(3, 0), instances=types.get(4, 0))
            uuids = [r[0] for r in con.execute("select uuid from AttachedFiles")]
            missing = [u for u in uuids if f"{u[0:2]}/{u[2:4]}/{u}" not in names]
            out.update(attachments=len(uuids), missing_attachments=len(missing), missing_sample=missing[:5])
        else:
            for t in ("experiments", "runs", "metrics", "params", "registered_models", "model_versions"):
                try:
                    out[t] = con.execute(f"select count(*) from {t}").fetchone()[0]
                except sqlite3.Error:
                    out[t] = None
            out["artifact_files"] = len([n for n in names if n.startswith("artifacts/")])
        con.close()
    print(json.dumps(out, ensure_ascii=False))
    return 0 if out["integrity"] == "ok" and not out.get("missing_attachments") else 1


def cmd_s3_verify(path: str) -> int:
    """物件 tar：objects/<key> 依序，最後一個成員是 _index.jsonl。核對每個物件的大小與 sha256。"""
    digests: dict[str, tuple[int, str]] = {}
    index: list[dict] = []
    with tarfile.open(path, "r|*") as tf:
        for m in tf:
            if not m.isfile():
                continue
            f = tf.extractfile(m)
            if m.name == "_index.jsonl":
                index = [json.loads(line) for line in f.read().decode("utf-8").splitlines() if line.strip()]
                continue
            h = hashlib.sha256()
            while chunk := f.read(1 << 20):
                h.update(chunk)
            digests[m.name[len("objects/"):]] = (m.size, h.hexdigest())
    bad = [o["key"] for o in index if digests.get(o["key"]) != (o["size"], o["sha256"])]
    extra = len(digests) - len(index)
    out = {"objects": len(index), "bytes": sum(o["size"] for o in index), "bad": len(bad), "bad_sample": bad[:5],
           "unindexed": extra}
    print(json.dumps(out, ensure_ascii=False))
    return 0 if index and not bad and extra == 0 else 1


def cmd_s3_index(path: str) -> int:
    """從物件 tar 取出 _index.jsonl 印到 stdout。"""
    with tarfile.open(path, "r|*") as tf:
        for m in tf:
            if m.name == "_index.jsonl":
                sys.stdout.write(tf.extractfile(m).read().decode("utf-8"))
                return 0
    return 1


def cmd_db_keys(sql_path: str, index_path: str) -> int:
    """平台資料庫內出現的物件鍵（projects/...）是否都在物件清單中（抽查，不作為失敗條件）。"""
    keys = {json.loads(line)["key"] for line in open(index_path, encoding="utf-8") if line.strip()}
    pat = re.compile(r'projects/[0-9]+/[^\s"\t\\,}\]]+')
    refs: set[str] = set()
    with open(sql_path, encoding="utf-8", errors="replace") as f:
        for line in f:
            refs.update(pat.findall(line))
    # 只檢查看起來是完整物件鍵的（有副檔名或很長的路徑）；前綴（目錄）不算
    exact = {r for r in refs if r in keys}
    prefixes = {r for r in refs - exact if any(k.startswith(r.rstrip("/") + "/") for k in keys)}
    missing = sorted(refs - exact - prefixes)
    print(json.dumps({"referenced": len(refs), "found": len(exact), "prefix_only": len(prefixes),
                      "not_found": len(missing), "not_found_sample": missing[:10]}, ensure_ascii=False))
    return 0


def cmd_kc_has_admin(username: str) -> int:
    """stdin：pg_restore --data-only -t realm -t user_entity 的輸出。master realm 有這個帳號才回 0。"""
    tables: dict[str, tuple[list[str], list[list[str]]]] = {}
    cur = None
    for line in sys.stdin.read().splitlines():
        if cur is None:
            m = re.match(r'^COPY public\.(realm|user_entity) \((.*)\) FROM stdin;$', line)
            if m:
                cur = m.group(1)
                tables[cur] = ([c.strip().strip('"') for c in m.group(2).split(",")], [])
            continue
        if line == "\\.":
            cur = None
            continue
        tables[cur][1].append(line.split("\t"))
    if "realm" not in tables or "user_entity" not in tables:
        return 1
    rc, rows = tables["realm"]
    master = {r[rc.index("id")] for r in rows if r[rc.index("name")] == "master"}
    uc, users = tables["user_entity"]
    found = any(u[uc.index("realm_id")] in master and u[uc.index("username")] == username for u in users)
    print("yes" if found else "no")
    return 0 if found else 1


def cmd_manifest_get(path: str, dotted: str) -> int:
    v = json.load(open(path, encoding="utf-8"))
    for part in dotted.split("."):
        v = v[part]
    print(v if not isinstance(v, (dict, list)) else json.dumps(v, ensure_ascii=False))
    return 0


def cmd_json_merge(out_path: str, *pairs: str) -> int:
    """json-merge out.json key=@file.json key2=value ...（把各段結果組成 manifest）"""
    data = json.load(open(out_path, encoding="utf-8")) if os.path.exists(out_path) else {}
    for p in pairs:
        k, v = p.split("=", 1)
        if v.startswith("@"):
            v = json.load(open(v[1:], encoding="utf-8"))
        else:
            try:
                v = json.loads(v)
            except ValueError:
                pass
        cur = data
        parts = k.split(".")
        for part in parts[:-1]:
            cur = cur.setdefault(part, {})
        cur[parts[-1]] = v
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
        f.write("\n")
    return 0


COMMANDS = {
    "pgcounts": cmd_pgcounts, "count-sql": cmd_count_sql, "compare-counts": cmd_compare_counts,
    "tar-summary": cmd_tar_summary, "sqlite-check": cmd_sqlite_check, "s3-verify": cmd_s3_verify,
    "s3-index": cmd_s3_index, "db-keys": cmd_db_keys, "manifest-get": cmd_manifest_get, "kc-has-admin": cmd_kc_has_admin, "json-merge": cmd_json_merge,
}

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in COMMANDS:
        print(__doc__, file=sys.stderr)
        sys.exit(2)
    sys.exit(COMMANDS[sys.argv[1]](*sys.argv[2:]))
