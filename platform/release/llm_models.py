"""客戶安裝包：LLM 模型下載的輔助程式（主機上執行，只用 Python 標準庫）。由 lib/models.sh 呼叫。

模型清單（JSON 陣列）與平台 API 的 app.llm.model_setup 用同一份格式：name、source、repo、revision、sha256、files…。
sha256 是「整個模型」的 hash：依檔名排序，把「檔名 + \\0 + 各檔內容 sha256」串起來再算 sha256
（與平台 app/llm/sources.py 的 content_hash_of 相同），所以在主機上核對通過的檔案，平台登錄時一定也會通過。

  llm_models.py names  --spec A.json [--spec B.json]                     列出清單裡的模型名稱
  llm_models.py info   --spec … --name N                                 repo、revision、是否需要 Token（tab 分隔）
  llm_models.py plan   --spec … --name N [--endpoint URL]                從 Hugging Face 取檔案清單：檔名、大小、sha256（LFS 才有）
  llm_models.py verify --spec … --name N --dir 目錄                      核對 目錄/N/ 的檔案；通過就寫 manifest.json
  llm_models.py select --spec … --name N [--name M]                      輸出只含這些模型的清單（給 model_setup 用）

結束代碼：0 成功；1 核對不符或錯誤；2 檔案不齊；3 連不上來源。
"""
import argparse
import fnmatch
import hashlib
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path, PurePosixPath

CHUNK = 8 * 1024 * 1024


def load_specs(paths):
    specs = {}
    for p in paths:
        for spec in json.loads(Path(p).read_text(encoding="utf-8")):
            specs.setdefault(spec["name"], spec)
    return specs


def spec_of(args):
    specs = load_specs(args.spec)
    if args.name not in specs:
        sys.exit(f"清單裡沒有模型 {args.name}（有：{'、'.join(specs)}）")
    return specs[args.name]


def selected(names, include):
    patterns = list(include or [])
    if not patterns:
        return sorted(names)
    return sorted(n for n in names
                  if any(fnmatch.fnmatch(n, p) or fnmatch.fnmatch(PurePosixPath(n).name, p) for p in patterns))


def content_hash_of(digests):
    digest = hashlib.sha256()
    for name in sorted(digests):
        digest.update(name.encode() + b"\0" + bytes.fromhex(digests[name]))
    return digest.hexdigest()


def file_sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def cmd_names(args):
    print("\n".join(load_specs(args.spec)))


def cmd_info(args):
    s = spec_of(args)
    if args.field == "sha256":
        print(s["sha256"])
        return
    if args.field == "load":
        print("yes" if s.get("load") else "no")
        return
    print(f"{s['repo']}\t{s['revision']}\t{'yes' if s.get('requires_token') else 'no'}\t{s.get('note', '')}")


def cmd_plan(args):
    s = spec_of(args)
    url = (f"{args.endpoint.rstrip('/')}/api/models/{urllib.parse.quote(s['repo'])}/revision/"
           f"{urllib.parse.quote(s['revision'], safe='')}?blobs=true")
    try:
        with urllib.request.urlopen(url, timeout=30) as r:
            meta = json.load(r)
    except urllib.error.HTTPError as exc:
        print(f"Hugging Face 回應 {exc.code}：{url}", file=sys.stderr)
        return 1
    except (urllib.error.URLError, OSError) as exc:
        print(f"連不上 Hugging Face（{exc}）", file=sys.stderr)
        return 3
    if not str(meta.get("sha", "")).startswith(s["revision"]):
        print(f"來源的版本 {meta.get('sha')} 與清單固定的 {s['revision']} 不同", file=sys.stderr)
        return 1
    siblings = {x["rfilename"]: x for x in meta.get("siblings", [])}
    for name in selected(siblings, s.get("files")):
        info = siblings[name]
        lfs = info.get("lfs") or {}
        size = int(lfs.get("size") or info.get("size") or 0)
        file_url = f"{args.endpoint.rstrip('/')}/{urllib.parse.quote(s['repo'])}/resolve/{s['revision']}/{urllib.parse.quote(name)}"
        print(f"{name}\t{size}\t{lfs.get('sha256') or '-'}\t{file_url}")
    return 0


def cmd_verify(args):
    s = spec_of(args)
    folder = Path(args.dir) / s["name"]
    if not folder.is_dir():
        print("沒有下載")
        return 2
    # 與平台的離線預載（OfflinePreloadSource.locate）看到的檔案完全相同：資料夾內除了 manifest.json 以外的所有檔案
    files = {p.relative_to(folder).as_posix(): p for p in sorted(folder.rglob("*"))
             if p.is_file() and p.name != "manifest.json"}
    names = selected(files, s.get("files"))
    if not names:
        print("沒有符合清單的檔案")
        return 2
    partial = [n for n in names if n.endswith(".part")]
    if partial:
        print(f"還有沒下載完的檔案：{'、'.join(partial)}")
        return 2
    # 已核對過的檔案（大小、修改時間不變就不再算一次 17 GB）；放在模型資料夾外面，平台才不會把它當成模型檔
    cache_path = Path(args.dir) / ".verified" / f"{s['name']}.json"
    cache_path.parent.mkdir(exist_ok=True)
    try:
        cache = json.loads(cache_path.read_text())
    except (OSError, ValueError):
        cache = {}
    digests = {}
    for n in names:
        st = files[n].stat()
        hit = cache.get(n)
        if hit and hit[0] == st.st_size and hit[1] == int(st.st_mtime):
            digests[n] = hit[2]
            continue
        print(f"  核對 {s['name']}/{n}（{st.st_size / 1e9:.1f} GB）", flush=True)
        digests[n] = file_sha256(files[n])
        cache[n] = [st.st_size, int(st.st_mtime), digests[n]]
    tmp = cache_path.with_suffix(".tmp")
    tmp.write_text(json.dumps(cache))
    os.replace(tmp, cache_path)
    got = content_hash_of(digests)
    if got != s["sha256"]:
        # 個別檔案的 hash 列出來，給 models.sh 判斷要刪哪個重抓（LFS 檔有官方 hash 可比對）
        print(f"整個模型的 hash 不符：{got}，清單登記的是 {s['sha256']}")
        for n in names:
            print(f"FILE\t{n}\t{digests[n]}")
        return 1
    manifest = folder / "manifest.json"
    manifest.write_text(json.dumps({"repo": s["repo"], "commit": s["revision"]}, ensure_ascii=False) + "\n")
    print(f"OK\t{sum(files[n].stat().st_size for n in names)}")
    return 0


def cmd_select(args):
    specs = load_specs(args.spec)
    missing = [n for n in args.name if n not in specs]
    if missing:
        sys.exit(f"清單裡沒有：{'、'.join(missing)}")
    out = [dict(specs[n]) for n in args.name]
    # --load 名稱|量化|cpu|記憶體GB|GPU類型|GPU數：清單沒有載入設定的模型（27B）用平台既有的載入設定再載入一次
    for item in args.load or []:
        name, q, cpu, mem, gtype, gcount = item.split("|")
        for spec in out:
            if spec["name"] == name and not spec.get("load"):
                spec["load"] = {"quantization": q, "cpu": int(cpu), "memory_gb": int(mem), "gpu_type": gtype,
                                "gpu_count": int(gcount)}
    json.dump(out, sys.stdout, ensure_ascii=False, indent=1)
    print()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="cmd", required=True)
    for name in ("names", "info", "plan", "verify", "select"):
        p = sub.add_parser(name)
        p.add_argument("--spec", action="append", required=True)
        if name in ("info", "plan", "verify"):
            p.add_argument("--name", required=True)
        if name == "select":
            p.add_argument("--name", action="append", required=True)
            p.add_argument("--load", action="append")
        if name == "info":
            p.add_argument("--field", choices=["sha256", "load"])
        if name == "plan":
            p.add_argument("--endpoint", default=os.environ.get("HF_ENDPOINT") or "https://huggingface.co")
        if name == "verify":
            p.add_argument("--dir", required=True)
    args = parser.parse_args(argv)
    return {"names": cmd_names, "info": cmd_info, "plan": cmd_plan, "verify": cmd_verify,
            "select": cmd_select}[args.cmd](args) or 0


if __name__ == "__main__":
    sys.exit(main())
