import os

import jwt

from app import grpc_inference
from app.identity import JwtVerifier
from app.imaging.orthanc import orthanc_from_env
from app.imaging.receive import start_poller
from app.keycloak import KeycloakIdentityProvider
from app.labeling import batch as autolabel_batch
from app.main import create_app
from app.scheduling import reconcile as job_reconcile
from app.settings import Settings
from app.storage import store_from_env


def build():
    s = Settings.from_env()
    jwks = jwt.PyJWKClient(s.oidc_jwks_url)
    verifier = JwtVerifier(issuer=s.oidc_issuer, audience=s.oidc_audience,
                           key_resolver=lambda token: jwks.get_signing_key_from_jwt(token).key)
    idp = KeycloakIdentityProvider(base_url=s.keycloak_base_url, realm=s.keycloak_realm,
                                   client_id=s.keycloak_client_id, client_secret=s.keycloak_client_secret)
    store = store_from_env(os.environ)  # STORAGE_BACKEND=local|s3
    app = create_app(database_url=s.database_url, verifier=verifier, idp=idp, store=store)
    app.state.orthanc = orthanc_from_env(os.environ)  # 未設定 ORTHANC_URL 時影像端點回 503
    start_poller(app, os.environ)  # DICOM 接收：每 DICOM_RECEIVE_POLL_SECONDS 秒（預設 15，0＝關閉）檢查新收到的影像
    job_reconcile.start(app, os.environ)  # 每 JOB_SYNC_SECONDS 秒（預設 60，0＝關閉）同步 queued／running 工作的實際狀態
    autolabel_batch.start(app.state)  # 批次自動影像標注：背景逐張處理，重新啟動後接手未完成的批次
    grpc_inference.start(app, os.environ)  # 招標七-8：gRPC 推論介面（GRPC_PORT，預設不啟動；components/grpc-inference）
    return app, idp


app, idp = build()
