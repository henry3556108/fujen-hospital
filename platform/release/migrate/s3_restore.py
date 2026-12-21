"""在平台 API 容器內執行（docker compose run --rm --no-deps api python /migrate-tools/s3_restore.py /migrate-data/objects.tar）。

把 s3_dump.py 產生的物件 tar 寫回平台 bucket（以 API 的物件儲存帳號）。
  --wipe   先刪除 bucket 內現有的全部物件（匯入端已確認目標沒有要保留的資料）
最後列出 bucket，核對物件數與總位元組，結果以 JSON 印在最後一行。失敗時 exit 1。
"""
import json
import os
import sys
import tarfile
import time

from minio import Minio
from minio.deleteobjects import DeleteObject

client = Minio(os.environ["S3_ENDPOINT"], access_key=os.environ["S3_ACCESS_KEY"],
               secret_key=os.environ["S3_SECRET_KEY"], secure=os.environ.get("S3_SECURE", "false").lower() == "true")
bucket = os.environ["S3_BUCKET"]
args = sys.argv[1:]
wipe = "--wipe" in args
path = [a for a in args if not a.startswith("--")][0]

for _ in range(30):
    try:
        next(iter(client.list_objects(bucket, prefix="__probe__")), None)
        break
    except Exception as exc:  # MinIO 剛啟動
        print(f"  物件儲存尚未就緒（{type(exc).__name__}），稍候重試", file=sys.stderr, flush=True)
        time.sleep(2)

if wipe:
    old = [DeleteObject(o.object_name) for o in client.list_objects(bucket, recursive=True)]
    errors = list(client.remove_objects(bucket, old))
    if errors:
        print(f"  刪除舊物件失敗：{errors[:3]}", file=sys.stderr)
        sys.exit(1)
    print(f"  已清空 bucket 原有物件 {len(old)} 個", file=sys.stderr, flush=True)

index = {}
put = 0
started = time.time()
with tarfile.open(path, "r|*") as tf:
    for m in tf:
        if not m.isfile():
            continue
        f = tf.extractfile(m)
        if m.name == "_index.jsonl":
            index = {o["key"]: o for o in map(json.loads, f.read().decode("utf-8").splitlines()) if o}
            continue
        key = m.name[len("objects/"):]
        client.put_object(bucket, key, f, m.size, content_type="application/octet-stream", part_size=64 << 20)
        put += 1
        if put % 500 == 0:
            print(f"  已寫入 {put} 個…", file=sys.stderr, flush=True)

# 內容類型與自訂 metadata 在 _index.jsonl（tar 的最後一個成員）：只有和預設不同的物件才補設定（copy 到自己）
from minio.commonconfig import REPLACE, CopySource  # noqa: E402

fixed = 0
for key, o in index.items():
    ct, meta = o.get("content_type") or "application/octet-stream", o.get("metadata") or {}
    if ct != "application/octet-stream" or meta:
        client.copy_object(bucket, key, CopySource(bucket, key), metadata={"Content-Type": ct, **meta},
                           metadata_directive=REPLACE)
        fixed += 1

listed = {o.object_name: o.size for o in client.list_objects(bucket, recursive=True)}
missing = [k for k, o in index.items() if listed.get(k) != o["size"]]
result = {"written": put, "expected": len(index), "in_bucket": len(listed), "bytes": sum(listed.values()),
          "metadata_fixed": fixed, "missing": len(missing), "missing_sample": missing[:5],
          "seconds": round(time.time() - started)}
print(json.dumps(result, ensure_ascii=False))
sys.exit(0 if index and not missing and put == len(index) else 1)
