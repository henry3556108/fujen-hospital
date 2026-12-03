"""HL7 V2 MLLP 接收：python -m app.fhir.mllp（部署層 components/hl7-mllp，預設不啟用）。

院方介面引擎以 MLLP（TCP，訊息包在 0x0B … 0x1C 0x0D 之間）送 HL7 V2，平台每則回一個 HL7 ACK：
- AA：已寫入 FHIR（與 HTTPS 送入同一套轉換：ADT^A01／A04／A08、ORU^R01）；
- AE：訊息內容不合格（MSA-3／ERR 帶原因），或 FHIR 伺服器暫時無法寫入（可重送）；
- AR：拒收：不是 HL7、不支援的訊息類型、來源 IP＋MSH-3／4 對不上 Admin 設定的對應（app.fhir.mllp_routes）、
  一個封包多則訊息、超過大小上限、掃毒不通過。
每則訊息（含拒收）都寫一筆 data_exchange 稽核；寫入 FHIR 的另有執行紀錄（FhirRun，trigger＝hl7v2）。

環境變數：DATABASE_URL、FHIR_URL（必填）；HL7_MLLP_PORT（預設 2575）；HL7_MLLP_ENCODING（院方訊息編碼，預設 utf-8，
台灣院內系統常見 big5／cp950）；HL7_MLLP_MAX_BYTES（單則上限，預設 1 MB）；HL7_MLLP_IDLE_SECONDS（連線閒置多久關閉，
預設 300）；CLAMAV_HOST 等（與平台 API 相同，有設就掃毒）。
"""
from __future__ import annotations

import logging
import os
import signal
import socketserver
import threading
from collections.abc import Callable
from datetime import datetime, timezone

from app.audit import AuditCategory, record
from app.fhir import etl, hl7v2, mllp_routes
from app.models import Project

log = logging.getLogger("fhir.mllp")

VT, FS, CR = b"\x0b", b"\x1c", b"\x0d"
DEFAULT_PORT = 2575
MAX_BYTES = 1024 * 1024
ACK_APPLICATION = "AI_PLATFORM"
# HL7 table 0357（ERR-3 錯誤代碼）
ERR_SEGMENT_SEQUENCE = "100"
ERR_REQUIRED_FIELD = "101"
ERR_UNSUPPORTED_TYPE = "200"
ERR_UNKNOWN_KEY = "204"
ERR_APPLICATION = "207"


def escape(text: str) -> str:
    """HL7 跳脫：\\ 先換，再換分隔符號；段落分隔（\\r、\\n）換空白。"""
    text = text.replace("\\", "\\E\\").replace("|", "\\F\\").replace("^", "\\S\\").replace("~", "\\R\\")
    return text.replace("&", "\\T\\").replace("\r", " ").replace("\n", " ")


def build_ack(header: dict, code: str, text: str = "", *, error_code: str | None = None,
              now: datetime | None = None) -> str:
    stamp = (now or datetime.now(timezone.utc)).astimezone().strftime("%Y%m%d%H%M%S%z")
    event = header.get("message_type", "").split("^")[1] if "^" in header.get("message_type", "") else ""
    control = header.get("control_id") or ""
    segments = [
        "|".join(["MSH", "^~\\&", escape(header.get("receiving_application") or ACK_APPLICATION),
                  escape(header.get("receiving_facility") or ACK_APPLICATION),
                  escape(header.get("sending_application") or ""), escape(header.get("sending_facility") or ""),
                  stamp, "", f"ACK^{event}^ACK" if event else "ACK", f"ACK{control}"[:20] or "ACK",
                  escape(header.get("processing_id") or "P"), escape(header.get("version") or "2.5.1")]),
        "|".join(["MSA", code, escape(control), escape(text[:500])]),
    ]
    if code != "AA":
        segments.append("|".join(["ERR", "", "", f"{error_code or ERR_APPLICATION}^^HL70357", "E", "", "", "",
                                  escape(text[:500])]))
    return "\r".join(segments) + "\r"


def frame(message: str | bytes, encoding: str = "utf-8") -> bytes:
    data = message.encode(encoding, errors="replace") if isinstance(message, str) else message
    return VT + data + FS + CR


def _audit_reject(make_session, *, remote_ip: str | None, header: dict, reason: str, code: str,
                  project_id: int | None = None, route: str | None = None) -> None:
    try:
        with make_session() as session:
            target = f"project:{project_id}/hl7v2-mllp" if project_id else "hl7v2-mllp"
            record(session, actor=f"mllp:{route or remote_ip or 'unknown'}", category=AuditCategory.DATA_EXCHANGE,
                   action="fhir.mllp.reject", target=target, result="rejected", source_ip=remote_ip,
                   detail={"ack": code, "reason": reason[:500], "control_id": header.get("control_id"),
                           "message_type": header.get("message_type"),
                           "sending_application": header.get("sending_application"),
                           "sending_facility": header.get("sending_facility")})
            session.commit()
    except Exception:   # 稽核寫不進去也要回 ACK；記在日誌
        log.exception("MLLP 拒收的稽核寫入失敗")


def handle_message(make_session: Callable, fhir, data: bytes, *, remote_ip: str | None, scanner=None,
                   encoding: str = "utf-8", max_bytes: int = MAX_BYTES) -> str:
    """處理一則 MLLP 訊息，回傳 ACK 本文（不含 MLLP 框）。
    順序：讀得到 MSH → 來源 IP＋MSH-3／4 對應到專案（身分＋邊界）→ 訊息類型 → 掃毒 → 轉換寫入。"""
    try:
        text = data.decode(encoding)
    except (UnicodeDecodeError, LookupError):
        header = hl7v2.message_header(data)
        reason = f"訊息不是 {encoding} 編碼"
        _audit_reject(make_session, remote_ip=remote_ip, header=header, reason=reason, code="AR")
        return build_ack(header, "AR", reason)
    text = text.strip("\r\n")
    header = hl7v2.message_header(text)

    def reject(reason: str, error_code: str, **extra) -> str:
        _audit_reject(make_session, remote_ip=remote_ip, header=header, reason=reason, code="AR", **extra)
        return build_ack(header, "AR", reason, error_code=error_code)

    if len(data) > max_bytes:
        return reject(f"訊息超過 {max_bytes // 1024} KB", ERR_APPLICATION)
    if not text.startswith("MSH|"):
        return reject("訊息必須以 MSH 區段開頭", ERR_SEGMENT_SEQUENCE)
    if len(hl7v2.split_messages(text)) != 1:
        return reject("一個 MLLP 封包只能有一則訊息", ERR_SEGMENT_SEQUENCE)
    with make_session() as session:
        found = mllp_routes.match(session, remote_ip=remote_ip, sending_application=header["sending_application"],
                                  sending_facility=header["sending_facility"])
        if found.route is None:
            return reject(found.reason or "沒有對應", ERR_UNKNOWN_KEY)
        route_name, project_id = found.route.name, found.route.project_id
        project = session.get(Project, project_id)
        if project is None:
            return reject("對應的專案已不存在", ERR_UNKNOWN_KEY)
        if header["message_type"] not in hl7v2.SUPPORTED_TYPES:
            return reject(f"不支援的訊息類型 {header['message_type'] or '（空白）'}"
                          f"（支援：{'、'.join(sorted(hl7v2.SUPPORTED_TYPES))}）", ERR_UNSUPPORTED_TYPE,
                          project_id=project_id, route=route_name)
        if scanner is not None:
            from app import scanning
            try:
                scanning.check(scanner, "fhir-hl7v2-mllp", data)
            except scanning.MalwareDetected as exc:
                return reject(f"掃毒不通過（{exc.signature}）", ERR_APPLICATION, project_id=project_id,
                              route=route_name)
            except scanning.ScannerUnavailable:
                _audit_reject(make_session, remote_ip=remote_ip, header=header, reason="掃毒服務暫時無法使用",
                              code="AE", project_id=project_id, route=route_name)
                return build_ack(header, "AE", "掃毒服務暫時無法使用，請稍後重送")
        run = etl.ingest_hl7(session, fhir, project=project, raw=text, actor=f"mllp:{route_name}",
                             source_ip=remote_ip)
        if run.status == "succeeded":
            written = "、".join(f"{k} {v} 筆" for k, v in sorted((run.resources_written or {}).items()))
            return build_ack(header, "AA", f"已寫入 {written}" if written else "")
        reasons = "；".join(r for e in run.errors or [] for r in e.get("reasons", []))
        if run.status == "rejected":
            return build_ack(header, "AE", reasons or "訊息內容不合格", error_code=ERR_REQUIRED_FIELD)
        return build_ack(header, "AE", f"寫入 FHIR 失敗，整則未寫入，請重送：{reasons}")


class _Handler(socketserver.BaseRequestHandler):
    server: "MllpServer"

    def handle(self) -> None:
        remote_ip = self.client_address[0]
        sock = self.request
        sock.settimeout(self.server.idle_seconds)
        buffer = b""
        limit = self.server.max_bytes + 16
        while True:
            try:
                chunk = sock.recv(65536)
            except OSError:
                return
            if not chunk:
                return
            buffer += chunk
            while True:
                start = buffer.find(VT)
                end = buffer.find(FS + CR, start + 1) if start >= 0 else -1
                if start < 0:
                    buffer = b""   # 框外的雜訊直接丟掉
                    break
                if end < 0:
                    if len(buffer) - start > limit:   # 超過上限還沒結束：回 AR 後關閉連線
                        sock.sendall(frame(build_ack(hl7v2.message_header(buffer[start + 1:start + 4096]), "AR",
                                                     "訊息超過大小上限"), self.server.encoding))
                        return
                    buffer = buffer[start:]
                    break
                data, buffer = buffer[start + 1:end], buffer[end + 2:]
                try:
                    ack = handle_message(self.server.make_session, self.server.fhir, data, remote_ip=remote_ip,
                                         scanner=self.server.scanner, encoding=self.server.encoding,
                                         max_bytes=self.server.max_bytes)
                except Exception:   # 資料庫暫時連不上等：回 AE 讓對方重送
                    log.exception("MLLP 訊息處理失敗")
                    ack = build_ack(hl7v2.message_header(data), "AE", "平台暫時無法處理，請稍後重送")
                sock.sendall(frame(ack, self.server.encoding))


class MllpServer(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, address, *, make_session, fhir, scanner=None, encoding="utf-8", max_bytes=MAX_BYTES,
                 idle_seconds=300.0):
        self.make_session, self.fhir, self.scanner = make_session, fhir, scanner
        self.encoding, self.max_bytes, self.idle_seconds = encoding, max_bytes, idle_seconds
        super().__init__(address, _Handler)


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(levelname)s %(message)s")
    from app.db import make_engine, make_sessionmaker
    from app.fhir.client import fhir_from_env
    from app.scanning import scanner_from_env
    client = fhir_from_env()
    if client is None or not os.environ.get("DATABASE_URL"):
        log.error("缺少環境變數 FHIR_URL 或 DATABASE_URL")
        return 2
    import app.main  # noqa: F401  載入所有資料表定義
    make_session = make_sessionmaker(make_engine(os.environ["DATABASE_URL"]))
    scanner = scanner_from_env(os.environ)
    encoding = os.environ.get("HL7_MLLP_ENCODING", "utf-8").strip() or "utf-8"
    "".encode(encoding)   # 編碼名稱錯誤時直接起不來（LookupError）
    port = int(os.environ.get("HL7_MLLP_PORT", DEFAULT_PORT))
    server = MllpServer(("0.0.0.0", port), make_session=make_session, fhir=client,
                        scanner=scanner if scanner.enabled else None, encoding=encoding,
                        max_bytes=int(os.environ.get("HL7_MLLP_MAX_BYTES", MAX_BYTES)),
                        idle_seconds=float(os.environ.get("HL7_MLLP_IDLE_SECONDS", "300")))
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: threading.Thread(target=server.shutdown, daemon=True).start())
    log.info("HL7 MLLP 接收啟動：埠 %s，編碼 %s，掃毒 %s", port, encoding, "開" if scanner.enabled else "關")
    server.serve_forever()
    server.server_close()
    log.info("HL7 MLLP 接收結束")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
