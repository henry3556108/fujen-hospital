"""發行版 compose：把每個服務的 build: 換成已載入的映像名稱（客戶端不建置、沒有原始碼）。

用法：python3 release_compose.py <deploy/local 目錄>
只改縮排兩格的服務底下的 build: 區塊；已有 image: 的服務只刪 build:。
"""
import re
import sys
from pathlib import Path

# compose 未指定 image 時的映像名稱：專案 ai-platform-<服務>；發行版統一用這些已建好的映像
IMAGES = {
    "api": "ai-platform-api:latest", "db-init": "ai-platform-api:latest", "minio-init": "ai-platform-api:latest",
    "fhir-worker": "ai-platform-api:latest", "autolabel": "ai-platform-fakes:latest",
    "fake-llm": "ai-platform-fakes:latest", "inference": "platform-trainer:dev", "web": "ai-platform-web:latest",
}


def convert(text: str) -> str:
    out, service, skip = [], None, False
    lines = text.splitlines(keepends=True)
    for i, line in enumerate(lines):
        m = re.match(r"^  ([a-z0-9-]+):\s*$", line)
        if m:
            service = m.group(1)
        if skip:
            if re.match(r"^      \S", line) or line.strip() == "":
                continue
            skip = False
        if re.match(r"^    build:", line):
            skip = True
            has_image = any(re.match(r"^    image:", other) for other in _service_lines(lines, i))
            if not has_image:
                out.append(f"    image: {IMAGES[service]}\n")
            continue
        out.append(line)
    return "".join(out)


def _service_lines(lines: list[str], at: int) -> list[str]:
    start = at
    while start > 0 and not re.match(r"^  [a-z0-9-]+:\s*$", lines[start]):
        start -= 1
    end = at + 1
    while end < len(lines) and not re.match(r"^  [a-z0-9-]+:\s*$|^\S", lines[end]):
        end += 1
    return lines[start:end]


def main() -> None:
    root = Path(sys.argv[1])
    for f in sorted(root.glob("compose*.yaml")):
        new = convert(f.read_text(encoding="utf-8"))
        assert "build:" not in new, f"{f} 仍有 build:"
        f.write_text(new, encoding="utf-8")
        print(f"  {f.name}")


if __name__ == "__main__":
    main()
