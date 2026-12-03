#!/usr/bin/env python3
"""用 MLLP 送 HL7 V2 訊息到平台（模擬院方介面引擎；只用 Python 標準函式庫，不需安裝任何套件）。

用法：
    python3 mllp_send.py 主機 埠 訊息檔.hl7 [訊息檔2.hl7 ...] [--encoding big5]
    python3 mllp_send.py 192.168.1.97 30575 adt_a01.hl7 oru_r01.hl7
    python3 mllp_send.py 192.168.1.97 30575 --sample adt     # 送內建的示範 ADT^A01
    python3 mllp_send.py 192.168.1.97 30575 --sample oru     # 送內建的示範 ORU^R01（檢驗結果）

每個檔案一則訊息（區段以 CR 或換行分隔皆可），同一條連線依序送出，印出平台回的 HL7 ACK（MSA-1：AA／AE／AR）。
平台要先在管理後台「院方介接」→「HL7 MLLP 接收」建立對應：來源 IP＝執行本程式的電腦、MSH-3＝SIM_HIS、MSH-4＝SIM_HOSP。
"""
import argparse
import re
import socket
import sys
from datetime import datetime

VT, FS, CR = b"\x0b", b"\x1c", b"\x0d"


def samples() -> dict[str, str]:
    now = datetime.now().strftime("%Y%m%d%H%M%S")
    stamp = datetime.now().strftime("%H%M%S")
    adt = "\r".join([
        f"MSH|^~\\&|SIM_HIS|SIM_HOSP|AI|PLATFORM|{now}||ADT^A01^ADT_A01|SIMADT{stamp}|P|2.5.1",
        f"EVN|A01|{now}",
        "PID|1||SIM-0001^^^SIM^MR||王^小明||19800102|M",
        f"PV1|1|I|W01^101^1||||D001^陳^醫師|||MED||||1|||D001^陳^醫師|IP|SIMVN0001||||||||||||||||||||||||||{now}",
    ])
    oru = "\r".join([
        f"MSH|^~\\&|SIM_HIS|SIM_HOSP|AI|PLATFORM|{now}||ORU^R01^ORU_R01|SIMORU{stamp}|P|2.5.1",
        "PID|1||SIM-0001^^^SIM^MR||王^小明||19800102|M",
        f"OBR|1|SIMPL{stamp}|SIMFL{stamp}|CBC^Complete blood count^L|||{now}",
        f"OBX|1|NM|2345-7^Glucose^LN||105|mg/dL|70-99|H|||F|||{now}",
        f"OBX|2|NM|718-7^Hemoglobin^LN||13.5|g/dL|12-16|N|||F|||{now}",
    ])
    return {"adt": adt, "oru": oru}


def read_message(path: str, encoding: str) -> bytes:
    with open(path, encoding=encoding) as f:
        text = f.read().lstrip("﻿")
    segments = [s for s in re.split(r"\r\n|\r|\n", text) if s.strip()]
    return "\r".join(segments).encode(encoding)


def send(sock: socket.socket, message: bytes) -> bytes:
    sock.sendall(VT + message + FS + CR)
    data = b""
    while not data.endswith(FS + CR):
        chunk = sock.recv(65536)
        if not chunk:
            raise ConnectionError("平台關閉了連線")
        data += chunk
    return data.strip(VT + FS + CR)


def main() -> int:
    parser = argparse.ArgumentParser(description="以 MLLP 送 HL7 V2 訊息（模擬院方介面引擎）")
    parser.add_argument("host")
    parser.add_argument("port", type=int)
    parser.add_argument("files", nargs="*")
    parser.add_argument("--sample", choices=["adt", "oru"], action="append", default=[])
    parser.add_argument("--encoding", default="utf-8")
    parser.add_argument("--timeout", type=float, default=30)
    args = parser.parse_args()
    messages = [(f"示範 {name.upper()}", samples()[name].encode(args.encoding)) for name in args.sample]
    messages += [(path, read_message(path, args.encoding)) for path in args.files]
    if not messages:
        parser.error("請給訊息檔或 --sample adt／oru")
    worst = 0
    with socket.create_connection((args.host, args.port), timeout=args.timeout) as sock:
        for label, message in messages:
            ack = send(sock, message).decode(args.encoding, errors="replace")
            msa = next((s.split("|") for s in ack.split("\r") if s.startswith("MSA|")), ["MSA", "??"])
            code, text = msa[1], (msa[3] if len(msa) > 3 else "")
            print(f"{label}: {code} {text}")
            worst = max(worst, {"AA": 0, "AE": 1}.get(code, 2))
    return worst


if __name__ == "__main__":
    sys.exit(main())
