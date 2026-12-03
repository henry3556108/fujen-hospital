"""部署模型的 gRPC 推論介面（招標七-8）：和 REST 的 POST /api/inference/{部署名稱}/predict 同一份程式。

- 介面定義：inference.proto（同目錄）；inference_pb2.py 由它產生（改 proto 後重新產生，見 tests/test_grpc_inference.py）。
- 每個呼叫依序：metadata 的 authorization 驗身分（API 權杖或 Keycloak 登入 Token，deps.authenticate_bearer）
  → 帳號存在且未停用（deps.active_user）→ 部署授權（service.allows：授權帳號清單或「開放給所有帳號」，拒絕留稽核）
  → 影像掃毒（與 REST 相同）→ 大小上限（INFERENCE_MAX_UPLOAD_MB）→ 推論並寫推論紀錄（方式 grpc）與稽核。
- 來源 IP：與 REST 相同規則（deps.forwarded_client_ip）：X-Forwarded-For 由右往左跳過叢集內代理的第一個位址，沒有時用連線位址。
- 錯誤碼：401→UNAUTHENTICATED、403→PERMISSION_DENIED、413→RESOURCE_EXHAUSTED、422→INVALID_ARGUMENT、
  503／502→UNAVAILABLE、404→NOT_FOUND。
- 啟動：環境變數 GRPC_PORT（預設 0＝不啟動；components/grpc-inference 設 50051）。只收明文 HTTP/2（h2c），
  TLS 在 Traefik 終止，NetworkPolicy 只讓 Traefik 連這個埠。
"""
from __future__ import annotations

import logging
import os
from collections.abc import Mapping
from concurrent import futures
from pathlib import Path
from typing import Any

import grpc
from fastapi import HTTPException
from google.protobuf import json_format, struct_pb2

from app import api_tokens, deps, scanning
from app.grpc_inference import inference_pb2 as pb
from app.training import service

log = logging.getLogger(__name__)

PROTO_PATH = Path(__file__).with_name("inference.proto")
SERVICE_NAME = "aiplatform.inference.v1.Inference"
MODE = "grpc"
# 訊息大小上限：與 REST 上傳上限（INFERENCE_MAX_UPLOAD_MB）相同，另加 1 MB 給欄位與 metadata
_OVERHEAD = 1024 * 1024

_CODES = {401: grpc.StatusCode.UNAUTHENTICATED, 403: grpc.StatusCode.PERMISSION_DENIED,
          404: grpc.StatusCode.NOT_FOUND, 409: grpc.StatusCode.FAILED_PRECONDITION,
          413: grpc.StatusCode.RESOURCE_EXHAUSTED, 400: grpc.StatusCode.INVALID_ARGUMENT,
          422: grpc.StatusCode.INVALID_ARGUMENT, 502: grpc.StatusCode.UNAVAILABLE, 503: grpc.StatusCode.UNAVAILABLE}


def max_message_bytes() -> int:
    return service.MAX_INFERENCE_BYTES + _OVERHEAD


def _message(detail: Any) -> str:
    if isinstance(detail, dict):
        return str(detail.get("message") or detail)
    return str(detail)


def peer_host(peer: str | None) -> str | None:
    """grpc 的 peer 字串（ipv4:10.42.0.5:51234、ipv6:[::1]:51234）取出位址。"""
    if not peer:
        return None
    kind, _, rest = peer.partition(":")
    if kind == "ipv4":
        return rest.rsplit(":", 1)[0]
    if kind == "ipv6":
        return rest.rsplit(":", 1)[0].strip("[]")
    return None


def _plain(value: Any) -> Any:
    """protobuf Struct 的數字一律是 double；整數值轉回 int，讓結構式資料和 REST 的 JSON 寫成同樣的 CSV。"""
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, dict):
        return {k: _plain(v) for k, v in value.items()}
    if isinstance(value, list):
        return [_plain(v) for v in value]
    return value


def _to_struct(data: dict) -> struct_pb2.Struct:
    out = struct_pb2.Struct()
    json_format.ParseDict(data, out)
    return out


class InferenceServicer:
    def __init__(self, state):
        self.state = state

    def predict(self, request: pb.PredictRequest, context: grpc.ServicerContext) -> pb.PredictResponse:
        metadata: Mapping[str, str] = {k.lower(): v for k, v in (context.invocation_metadata() or ())
                                       if isinstance(v, str)}
        source_ip = deps.forwarded_client_ip(metadata.get("x-forwarded-for"), peer_host(context.peer()))
        authorization = metadata.get("authorization", "")
        raw = authorization[7:].strip() if authorization.lower().startswith("bearer ") else ""
        # 稽核標上 API 權杖代號：與 REST 的中介層（main._mark_api_token）相同
        reset = api_tokens.current_token_prefix.set(api_tokens.token_code(raw) if api_tokens.looks_like_token(raw) else None)
        try:
            out = self._predict(request, authorization, source_ip)
        except HTTPException as exc:
            context.abort(_CODES.get(exc.status_code, grpc.StatusCode.INTERNAL), _message(exc.detail))
        except service.TrainingError as exc:
            context.abort(_CODES.get(exc.status_code, grpc.StatusCode.INTERNAL), str(exc))
        except scanning.ScannerUnavailable as exc:
            context.abort(grpc.StatusCode.UNAVAILABLE, f"掃毒服務暫時無法使用，為安全起見已拒絕上傳（{exc}）")
        except Exception:  # noqa: BLE001  不把內部錯誤細節回給呼叫端
            log.exception("gRPC 推論失敗")
            context.abort(grpc.StatusCode.INTERNAL, "推論失敗，請洽系統管理者")
        finally:
            api_tokens.current_token_prefix.reset(reset)
        return pb.PredictResponse(inference_id=int(out["inference_id"]), result=_to_struct(out))

    def _predict(self, request: pb.PredictRequest, authorization: str, source_ip: str | None) -> dict:
        from app.training.router import scan_images

        name = request.deployment
        # 與 REST 同一個路徑：API 權杖的路徑範圍檢查結果也相同
        identity, _ = deps.authenticate_bearer(self.state, authorization, path=f"/api/inference/{name}/predict",
                                               method="POST", source_ip=source_ip)
        with self.state.sessionmaker() as session:
            user = deps.active_user(session, identity)
            rows = [_plain(json_format.MessageToDict(r)) for r in request.rows] or None
            files = [(f.name or "upload", f.data) for f in request.files] or None
            blocked: list[dict] = []
            if files:   # 先確認授權再掃毒：未授權的呼叫一律拒絕（與 REST 相同）
                service.authorised_deployment(session, name=name, user=user, source_ip=source_ip)
                if sum(len(d) for _, d in files) > service.MAX_INFERENCE_BYTES:
                    raise service.TooLarge(f"上傳檔案超過上限 {service.MAX_INFERENCE_BYTES // 1024 // 1024} MB")
                files, blocked = scan_images(self.state.scanner, files)   # 送檔一律當影像（與 REST multipart 相同）
            return service.online_predict(session, self.state, name=name, user=user, rows=rows, files=files,
                                          blocked=blocked, source_ip=source_ip, mode=MODE)


def handler(state) -> grpc.GenericRpcHandler:
    servicer = InferenceServicer(state)
    return grpc.method_handlers_generic_handler(SERVICE_NAME, {
        "Predict": grpc.unary_unary_rpc_method_handler(
            servicer.predict, request_deserializer=pb.PredictRequest.FromString,
            response_serializer=pb.PredictResponse.SerializeToString),
    })


def build_server(state, address: str, *, max_workers: int = 8) -> tuple[grpc.Server, int]:
    """建立（尚未啟動的）gRPC 伺服器；回傳實際綁定的埠（address 用 :0 時由系統挑）。"""
    size = max_message_bytes()
    server = grpc.server(futures.ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="grpc-inference"),
                         options=[("grpc.max_receive_message_length", size), ("grpc.max_send_message_length", size)])
    server.add_generic_rpc_handlers((handler(state),))
    port = server.add_insecure_port(address)
    return server, port


def start(app, env: Mapping[str, str] = os.environ) -> grpc.Server | None:
    """GRPC_PORT 有設（非 0）才啟動；舊環境不設照舊只有 REST。"""
    try:
        port = int(env.get("GRPC_PORT", "0") or 0)
    except ValueError:
        log.warning("GRPC_PORT 不是數字，不啟動 gRPC 推論介面")
        return None
    if port <= 0:
        return None
    workers = int(env.get("GRPC_MAX_WORKERS", "8") or 8)
    server, bound = build_server(app.state, f"[::]:{port}", max_workers=workers)
    server.start()
    app.state.grpc_server = server
    log.info("gRPC 推論介面已啟動（埠 %s，訊息上限 %s MB）", bound, max_message_bytes() // 1024 // 1024)
    return server
