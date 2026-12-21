"""在平台 API 容器內執行（kubectl exec -i deploy/api -- /app/.venv/bin/python - < s3_dump.py > objects.tar）。

以平台 API 的物件儲存帳號（S3_ACCESS_KEY，只能讀寫平台 bucket）逐一讀出全部物件，串流成 tar 寫到 stdout：
  objects/<物件鍵>   物件內容
  _index.jsonl       最後一個成員：每個物件一列 {key, size, sha256, etag, content_type, metadata}
只讀，不修改任何物件。進度與錯誤寫 stderr。
"""
import hashlib
import io
import json
import os
import sys
import tarfile
import time

from minio import Minio

client = Minio(os.environ["S3_ENDPOINT"], access_key=os.environ["S3_ACCESS_KEY"],
               secret_key=os.environ["S3_SECRET_KEY"], secure=os.environ.get("S3_SECURE", "false").lower() == "true")
bucket = os.environ["S3_BUCKET"]
out = tarfile.open(fileobj=sys.stdout.buffer, mode="w|", format=tarfile.PAX_FORMAT)


class Hashing(io.RawIOBase):
    def __init__(self, raw):
        self.raw, self.h, self.n = raw, hashlib.sha256(), 0

    def readable(self):
        return True

    def read(self, size=-1):
        data = self.raw.read(size if size and size > 0 else 1 << 20)
        self.h.update(data)
        self.n += len(data)
        return data


index = []
started = time.time()
for obj in client.list_objects(bucket, recursive=True):
    if obj.is_dir:
        continue
    resp = client.get_object(bucket, obj.object_name)
    try:
        size = int(resp.headers.get("Content-Length", obj.size))
        meta = {k[len("x-amz-meta-"):]: v for k, v in resp.headers.items() if k.lower().startswith("x-amz-meta-")}
        info = tarfile.TarInfo("objects/" + obj.object_name)
        info.size = size
        info.mtime = obj.last_modified.timestamp() if obj.last_modified else time.time()
        info.mode = 0o644
        src = Hashing(resp)
        out.addfile(info, fileobj=src)
        if src.n != size:
            raise RuntimeError(f"{obj.object_name}：讀到 {src.n} 位元組，應為 {size}")
        index.append({"key": obj.object_name, "size": size, "sha256": src.h.hexdigest(),
                      "etag": (obj.etag or "").strip('"'), "content_type": resp.headers.get("Content-Type", ""),
                      "metadata": meta})
    finally:
        resp.close()
        resp.release_conn()
    if len(index) % 500 == 0:
        print(f"  物件 {len(index)} 個…", file=sys.stderr, flush=True)

data = "".join(json.dumps(o, ensure_ascii=False) + "\n" for o in index).encode("utf-8")
info = tarfile.TarInfo("_index.jsonl")
info.size = len(data)
info.mtime = time.time()
out.addfile(info, fileobj=io.BytesIO(data))
out.close()
sys.stdout.buffer.flush()
print(f"  物件共 {len(index)} 個、{sum(o['size'] for o in index)} 位元組（{time.time() - started:.0f} 秒）",
      file=sys.stderr, flush=True)
