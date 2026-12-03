"""HL7 V2 MLLP 接收：來源 IP＋MSH-3／4 對應專案、HL7 ACK（AA／AE／AR）、拒收稽核、對應表管理。"""
import socket
import threading

import pytest
from sqlalchemy import select

from app.fhir import mllp
from app.fhir.mllp_routes import Hl7MllpRoute
from app.models import AuditLog
from app.permissions import Role

ROUTES = "/api/admin/hl7-mllp/routes"
ENGINE_IP = "10.20.30.40"


@pytest.fixture
def p1(make_project):
    return make_project("P1-mllp")


@pytest.fixture
def p2(make_project):
    return make_project("P2-mllp")


@pytest.fixture
def route(client, admin):
    def _route(project, **extra):
        body = {"name": extra.pop("name", "院方介面引擎"), "project_id": project.id, "source_host": ENGINE_IP,
                "sending_application": "SYNTH_HIS", "sending_facility": "SYNTH_HOSP", **extra}
        response = client.post(ROUTES, headers=admin, json=body)
        assert response.status_code == 201, response.text
        return response.json()
    return _route


@pytest.fixture
def handle(app, fhir):
    def _handle(message, ip=ENGINE_IP, **kw):
        data = message.encode() if isinstance(message, str) else message
        ack = mllp.handle_message(app.state.sessionmaker, fhir, data, remote_ip=ip, **kw)
        segments = dict((s.split("|")[0], s.split("|")) for s in ack.strip("\r").split("\r"))
        return segments["MSA"][1], ack
    return _handle


def test_routed_message_is_written_and_acked_aa(handle, route, p1, fhir, hl7_messages, session):
    route(p1)
    code, ack = handle(hl7_messages[0])
    assert code == "AA", ack
    msh, msa = ack.split("\r")[0].split("|"), ack.split("\r")[1].split("|")
    assert msh[2:6] == ["FHIR_GW", "AI_PLATFORM", "SYNTH_HIS", "SYNTH_HOSP"] and msh[8] == "ACK^A01^ACK"
    assert msa[2] == "MSG42-0001"
    assert fhir.count(p1.id, "Patient") == 1
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "fhir.hl7v2.receive")).one()
    assert audit.actor == "mllp:院方介面引擎" and audit.source_ip == ENGINE_IP and audit.result == "success"


@pytest.mark.parametrize("ip, app_name, expected", [
    ("10.99.0.1", "SYNTH_HIS", "沒有對應"),       # 來源 IP 不符
    (ENGINE_IP, "OTHER_HIS", "沒有對應"),         # MSH-3 不符
])
def test_unrouted_message_is_rejected_ar_and_audited(handle, route, p1, fhir, hl7_messages, session, ip, app_name,
                                                     expected):
    route(p1)
    code, ack = handle(hl7_messages[0].replace("SYNTH_HIS", app_name), ip=ip)
    assert code == "AR" and expected in ack and "ERR|" in ack
    assert fhir.tenants() == []
    audit = session.scalars(select(AuditLog).where(AuditLog.action == "fhir.mllp.reject")).one()
    assert audit.result == "rejected" and audit.source_ip == ip and audit.detail["ack"] == "AR"


def test_facility_blank_means_any_facility(handle, route, p1, fhir, hl7_messages):
    route(p1, sending_facility="")
    assert handle(hl7_messages[0].replace("SYNTH_HOSP", "BRANCH_HOSP"))[0] == "AA"


def test_ambiguous(handle, route, p1, p2, fhir, hl7_messages):
    route(p1)
    route(p2, name="另一個專案", source_host="10.20.30.0/24")
    code, ack = handle(hl7_messages[0])
    assert code == "AR" and "對應重複" in ack


def test_content_errors_ack_ae_and_unsupported_type_ar(handle, route, p1, fhir, invalid_hl7, hl7_messages):
    route(p1)
    code, ack = handle(invalid_hl7["adt_a01_missing_pid3.hl7"])
    assert code == "AE" and "PID-3" in ack
    code, ack = handle(hl7_messages[0].replace("ADT^A01^ADT_A01", "ORM^O01"))
    assert code == "AR" and "不支援的訊息類型" in ack
    assert handle("hello")[0] == "AR"
    assert handle(hl7_messages[0] + "\r" + hl7_messages[1])[0] == "AR"   # 一個封包兩則


def test_unknown_sender_does_not_learn_supported_types(handle, hl7_messages):
    code, ack = handle(hl7_messages[0].replace("ADT^A01^ADT_A01", "ORM^O01"))
    assert code == "AR" and "沒有對應" in ack and "支援" not in ack


def test_fhir_down_acks_ae_for_retry(handle, route, p1, fhir, hl7_messages):
    route(p1)
    fhir.offline = True
    code, ack = handle(hl7_messages[0])
    assert code == "AE" and "請重送" in ack


def test_encoding_big5(handle, route, p1, fhir, hl7_messages):
    route(p1)
    message = hl7_messages[0].replace("TSAI^JACK", "蔡^傑克")
    assert handle(message.encode("big5"), encoding="big5")[0] == "AA"
    assert fhir.all(p1.id, "Patient")[0]["name"][0]["family"] == "蔡"
    assert handle(message.encode("big5"))[0] == "AR"   # 編碼不符：拒收


def test_ack_escapes_delimiters():
    ack = mllp.build_ack({"control_id": "X|1", "message_type": "ADT^A01"}, "AE", "a|b^c~d&e\\f")
    assert "a\\F\\b\\S\\c\\R\\d\\T\\e\\E\\f" in ack and ack.split("\r")[1].split("|")[2] == "X\\F\\1"


def test_mllp_server_over_tcp(app, fhir, route, p1, hl7_messages):
    route(p1, source_host="127.0.0.1")
    server = mllp.MllpServer(("127.0.0.1", 0), make_session=app.state.sessionmaker, fhir=fhir, idle_seconds=5)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with socket.create_connection(server.server_address, timeout=5) as sock:
            acks = []
            for message in hl7_messages[:2]:   # 同一條連線連送兩則
                sock.sendall(mllp.frame(message))
                data = b""
                while not data.endswith(mllp.FS + mllp.CR):
                    data += sock.recv(4096)
                acks.append(data)
        assert all(a.startswith(mllp.VT) for a in acks)
        assert [a.decode().split("\r")[1].split("|")[1] for a in acks] == ["AA", "AA"]
        assert fhir.count(p1.id, "Patient") == 2
    finally:
        server.shutdown()
        server.server_close()


def test_route_admin_api(client, admin, member, route, p1, session):
    made = route(p1)
    assert made["source_host"] == ENGINE_IP and made["enabled"] is True and made["project_name"] == "P1-mllp"
    pi = member(p1, "pi01", Role.PRINCIPAL_INVESTIGATOR)
    assert client.get(ROUTES, headers=pi).status_code == 403
    for body, field in [({"source_host": "his.hosp"}, "source_host"), ({"source_host": "10.0.0.0/8"}, "source_host"),
                        ({"sending_application": ""}, "sending_application"), ({"name": "院方介面引擎"}, "name")]:
        payload = {"name": "n2", "project_id": p1.id, "source_host": "10.1.1.1", "sending_application": "A", **body}
        response = client.post(ROUTES, headers=admin, json=payload)
        assert response.status_code == 422 and response.json()["detail"]["errors"][0]["field"] == field
    assert client.patch(f"{ROUTES}/{made['id']}", headers=admin, json={"enabled": False}).json()["enabled"] is False
    assert client.delete(f"{ROUTES}/{made['id']}", headers=admin).status_code == 204
    assert session.scalars(select(Hl7MllpRoute)).all() == []
    actions = [a.action for a in session.scalars(select(AuditLog).where(AuditLog.action.like("fhir.mllp.route%")))]
    assert actions == ["fhir.mllp.route.create", "fhir.mllp.route.disable", "fhir.mllp.route.delete"]


def test_disabled_route_rejects_and_events_list(client, admin, handle, route, p1, fhir, hl7_messages):
    made = route(p1)
    assert handle(hl7_messages[0])[0] == "AA"
    client.patch(f"{ROUTES}/{made['id']}", headers=admin, json={"enabled": False})
    code, ack = handle(hl7_messages[1])
    assert code == "AR" and "對應已停用" in ack and "沒有對應" not in ack
    events = client.get("/api/admin/hl7-mllp/events", headers=admin).json()
    assert [e["ack"] for e in events] == ["AR", "AA"]
    assert events[1]["control_id"] == "MSG42-0001" and events[0]["source_ip"] == ENGINE_IP
    assert "對應已停用" in events[0]["reason"]
    # 其他來源仍是「沒有對應」，不會因為有停用的對應而改寫
    code, ack = handle(hl7_messages[1], ip="10.99.0.1")
    assert code == "AR" and "沒有對應" in ack
