"""平台 DICOM 節點（Orthanc）的介面。

`OrthancClient` 只有平台需要的 5 個動作（DICOM 接收與 DICOMweb 另用 `ReceiveNode` 的動作）；`InMemoryOrthanc` 給單元測試（內含一個模擬 PACS），
`HttpOrthanc` 走 Orthanc REST（/instances、/modalities/{pacs}/query|move、/tools/find）。
PACS 查詢都在 Study 層級。查詢鍵：StudyInstanceUID、AccessionNumber、PatientID、PatientSex、
StudyDate（YYYYMMDD 或 YYYYMMDD-YYYYMMDD）、StudyDescription、Modality。
"""
import fnmatch
import io
import json
from collections.abc import Mapping
from typing import Protocol

import httpx
import pydicom

from app.imaging.dicom import InvalidDicom, parse_dicom


class OrthancError(RuntimeError):
    pass


_RETURN_KEYS = ["StudyInstanceUID", "AccessionNumber", "PatientID", "PatientSex", "StudyDate",
                "StudyDescription", "ModalitiesInStudy", "NumberOfStudyRelatedSeries",
                "NumberOfStudyRelatedInstances"]
# DICOMweb 研究查詢回應要補的研究／病人標籤（平台索引沒有存的）
_STUDY_TAGS = ("PatientName", "PatientBirthDate", "StudyTime", "StudyID", "ReferringPhysicianName")
QUERY_KEYS = {"StudyInstanceUID", "AccessionNumber", "PatientID", "PatientSex", "StudyDate",
              "StudyDescription", "Modality"}


class OrthancClient(Protocol):
    def store(self, data: bytes) -> str: ...
    def pacs_find(self, query: Mapping[str, str]) -> list[dict]: ...
    def pacs_move(self, study_uid: str) -> None: ...
    def study_instances(self, study_uid: str) -> list[bytes]: ...
    # timeout：這次呼叫每個 HTTP 請求的逾時秒數（刪除影像的請求有時間上限）；None＝用客戶端預設
    def delete(self, sop_instance_uid: str, *, timeout: float | None = None) -> None: ...
    # 平台節點裡這個 Study Instance UID 的（PatientID, AccessionNumber）；匯入前比對，避免冒用他人研究的 UID
    def study_identities(self, study_uid: str) -> set[tuple[str, str]]: ...


class ReceiveNode(Protocol):
    """DICOM 接收（設備以 C-STORE 送進來）與 DICOMweb 研究查詢用到的動作。"""
    def changes(self, since: int, limit: int) -> dict: ...                 # Orthanc /changes 的回應
    def instance_metadata(self, orthanc_id: str) -> dict | None: ...        # Origin、RemoteAET…；不存在回 None
    def instance_file(self, orthanc_id: str) -> bytes: ...
    def pacs_aet(self) -> str | None: ...
    def receive_modalities(self) -> dict[str, dict]: ...                    # 平台登錄的接收端：名稱 → 設定（AET、Host、Allow…）
    def put_receive_modality(self, name: str, aet: str, host: str) -> None: ...
    def delete_receive_modality(self, name: str) -> None: ...
    def study_tags(self, study_uid: str) -> dict[str, str]: ...             # 研究與病人的主要標籤（查不到回空）


RECEIVE_PREFIX = "recv-"   # 平台替 DICOM 接收對應登錄到 Orthanc 的 modality 名稱前綴
# 接收端只收不查：只允許 C-ECHO 與 C-STORE。查詢影像一律走 DICOMweb（QIDO-RS，需帶平台權杖、依專案與 Accession 範圍回答）；
# DIMSE 沒有平台身分，不可回答 C-FIND／C-MOVE／C-GET（否則會回出整個節點、跨專案的研究）。
RECEIVE_PERMISSIONS = {"AllowEcho": True, "AllowStore": True, "AllowFind": False, "AllowFindWorklist": False,
                       "AllowMove": False, "AllowGet": False, "AllowNAction": False, "AllowEventReport": False}


def _matches(value: str, pattern: str, key: str) -> bool:
    if not pattern:
        return True
    if key == "StudyDate" and "-" in pattern:
        lo, hi = pattern.split("-", 1)
        return (not lo or value >= lo) and (not hi or value <= hi)
    if key == "Modality":
        return pattern.upper() in value.upper().split("\\")
    return fnmatch.fnmatchcase(value.upper(), pattern.upper())


class InMemoryOrthanc:
    def __init__(self, pacs: list[bytes] | None = None, pacs_aet: str = "PACS"):
        self.instances: dict[str, bytes] = {}     # SOP Instance UID -> 檔案（平台節點）
        self.pacs: dict[str, bytes] = {parse_dicom(d).sop_instance_uid: d for d in pacs or []}
        self.pacs_aet_value = pacs_aet
        self.metadata: dict[str, dict] = {}       # Orthanc ID -> Origin、RemoteAET…
        self.change_log: list[dict] = []          # 與 Orthanc /changes 相同的欄位
        self.modalities: dict[str, dict] = {}     # 執行期登錄的 modality：名稱 -> 設定（與 Orthanc /modalities?expand 相同）

    def _keep(self, data: bytes, metadata: dict) -> str:
        try:
            sop = parse_dicom(data).sop_instance_uid
        except InvalidDicom as exc:
            raise OrthancError(f"影像節點拒收：{exc}") from exc
        oid = f"orthanc-{sop}"
        if sop not in self.instances:
            self.change_log.append({"Seq": len(self.change_log) + 1, "ChangeType": "NewInstance",
                                    "ResourceType": "Instance", "ID": oid})
            self.metadata[oid] = metadata
            self.instances[sop] = data
        elif metadata.get("Origin") == "DicomProtocol":
            # 與平台節點的 dimse-resend.lua 相同：已存在的不存新檔（保留第一份），經 DIMSE 收到的在既有影像寫 PlatformResend
            info = parse_dicom(data)
            self.metadata[oid]["PlatformResend"] = json.dumps({
                "RemoteAET": metadata.get("RemoteAET", ""), "RemoteIP": metadata.get("RemoteIP", ""),
                "CalledAET": metadata.get("CalledAET", ""), "PatientID": info.patient_id,
                "AccessionNumber": info.accession_number, "StudyInstanceUID": info.study_instance_uid,
                "SeriesInstanceUID": info.series_instance_uid, "SOPInstanceUID": sop})
            self.change_log.append({"Seq": len(self.change_log) + 1, "ChangeType": "UpdatedMetadata",
                                    "ResourceType": "Instance", "ID": oid})
        return oid

    def store(self, data: bytes) -> str:
        return self._keep(data, {"Origin": "RestApi"})

    def study_identities(self, study_uid: str) -> set[tuple[str, str]]:
        found = set()
        for data in self.instances.values():
            info = parse_dicom(data)
            if info.study_instance_uid == study_uid:
                found.add((info.patient_id, info.accession_number))
        return found

    def receive(self, data: bytes, remote_aet: str, remote_ip: str = "10.0.0.5") -> str:
        """模擬設備以 C-STORE 送進平台節點。"""
        return self._keep(data, {"Origin": "DicomProtocol", "RemoteAET": remote_aet, "RemoteIP": remote_ip,
                                 "CalledAET": "PLATFORM"})

    # --- ReceiveNode ---
    def changes(self, since: int, limit: int) -> dict:
        page = [c for c in self.change_log if c["Seq"] > since][:limit]
        last = page[-1]["Seq"] if page else max(since, len(self.change_log))
        return {"Changes": page, "Done": last >= len(self.change_log), "Last": last}

    def _sop_of(self, orthanc_id: str) -> str | None:
        sop = orthanc_id.removeprefix("orthanc-")
        return sop if sop in self.instances else None

    def instance_metadata(self, orthanc_id: str) -> dict | None:
        return dict(self.metadata.get(orthanc_id, {})) if self._sop_of(orthanc_id) else None

    def instance_file(self, orthanc_id: str) -> bytes:
        sop = self._sop_of(orthanc_id)
        if sop is None:
            raise OrthancError(f"影像節點回應 404：找不到 {orthanc_id}")
        return self.instances[sop]

    def pacs_aet(self) -> str | None:
        return self.pacs_aet_value

    def receive_modalities(self) -> dict[str, dict]:
        return {name: dict(cfg) for name, cfg in self.modalities.items()}

    def put_receive_modality(self, name: str, aet: str, host: str) -> None:
        self.modalities[name] = {"AET": aet, "Host": host, "Port": 104, **RECEIVE_PERMISSIONS}

    def delete_receive_modality(self, name: str) -> None:
        self.modalities.pop(name, None)

    def study_tags(self, study_uid: str) -> dict[str, str]:
        for data in self.instances.values():
            ds = pydicom.dcmread(io.BytesIO(data), stop_before_pixels=True)
            if str(ds.get("StudyInstanceUID", "")) == study_uid:
                return {k: str(ds.get(k, "") or "") for k in _STUDY_TAGS}
        return {}

    def pacs_find(self, query: Mapping[str, str]) -> list[dict]:
        studies: dict[str, dict] = {}
        for data in self.pacs.values():
            info = parse_dicom(data)
            s = studies.setdefault(info.study_instance_uid, {
                "StudyInstanceUID": info.study_instance_uid, "AccessionNumber": info.accession_number,
                "PatientID": info.patient_id, "PatientSex": info.patient_sex, "StudyDate": info.study_date,
                "StudyDescription": info.study_description, "_mods": set(), "_series": set(), "_n": 0})
            s["_mods"].add(info.modality)
            s["_series"].add(info.series_instance_uid)
            s["_n"] += 1
        answers = []
        for s in studies.values():
            answer = {k: v for k, v in s.items() if not k.startswith("_")}
            answer["ModalitiesInStudy"] = "\\".join(sorted(s["_mods"]))
            answer["Modality"] = answer["ModalitiesInStudy"]
            answer["NumberOfStudyRelatedSeries"] = str(len(s["_series"]))
            answer["NumberOfStudyRelatedInstances"] = str(s["_n"])
            if all(_matches(answer.get(k, ""), v, k) for k, v in query.items()):
                answers.append(answer)
        return sorted(answers, key=lambda a: a["StudyInstanceUID"])

    def pacs_move(self, study_uid: str) -> None:
        moved = [d for d in self.pacs.values() if parse_dicom(d).study_instance_uid == study_uid]
        if not moved:
            raise OrthancError(f"PACS 找不到研究 {study_uid}")
        for data in moved:      # C-MOVE：PACS 以 C-STORE 回送到平台節點
            self._keep(data, {"Origin": "DicomProtocol", "RemoteAET": self.pacs_aet_value, "CalledAET": "PLATFORM"})

    def study_instances(self, study_uid: str) -> list[bytes]:
        return [d for d in self.instances.values() if parse_dicom(d).study_instance_uid == study_uid]

    def delete(self, sop_instance_uid: str, *, timeout: float | None = None) -> None:
        self.instances.pop(sop_instance_uid, None)


class HttpOrthanc:
    def __init__(self, base_url: str, *, username: str | None = None, password: str | None = None,
                 pacs_modality: str = "pacs", timeout: float = 30.0, transport: httpx.BaseTransport | None = None):
        self.pacs_modality = pacs_modality
        auth = (username, password) if username else None
        self._http = httpx.Client(base_url=base_url, auth=auth, timeout=timeout, transport=transport)

    def _call(self, method: str, path: str, **kwargs) -> httpx.Response:
        try:
            response = self._http.request(method, path, **kwargs)
        except httpx.HTTPError as exc:
            raise OrthancError(f"無法連線影像節點：{type(exc).__name__}") from exc
        if response.status_code >= 400:
            try:
                message = response.json().get("Message") or response.text
            except ValueError:
                message = response.text
            raise OrthancError(f"影像節點回應 {response.status_code}：{message[:200]}")
        return response

    def store(self, data: bytes) -> str:
        return self._call("POST", "/instances", content=data,
                          headers={"Content-Type": "application/dicom"}).json()["ID"]

    def study_identities(self, study_uid: str) -> set[tuple[str, str]]:
        # Orthanc 依 PatientID＋StudyUID 分研究資源，同一個 UID 可能有多個；DICOMweb 依 UID 會把它們合在一起回答
        found = self._call("POST", "/tools/find", json={"Level": "Study", "Expand": True,
                                                        "Query": {"StudyInstanceUID": study_uid}}).json()
        return {(str((f.get("PatientMainDicomTags") or {}).get("PatientID", "") or "").strip(),
                 str((f.get("MainDicomTags") or {}).get("AccessionNumber", "") or "").strip()) for f in found}

    def pacs_find(self, query: Mapping[str, str]) -> list[dict]:
        q = {k: "" for k in _RETURN_KEYS}
        for k, v in query.items():
            q["ModalitiesInStudy" if k == "Modality" else k] = v
        qid = self._call("POST", f"/modalities/{self.pacs_modality}/query",
                         json={"Level": "Study", "Query": q}).json()["ID"]
        answers = []
        for index in self._call("GET", f"/queries/{qid}/answers").json():
            content = self._call("GET", f"/queries/{qid}/answers/{index}/content", params={"simplify": ""}).json()
            content["Modality"] = content.get("ModalitiesInStudy", "")
            answers.append(content)
        return answers

    def pacs_move(self, study_uid: str) -> None:
        self._call("POST", f"/modalities/{self.pacs_modality}/move",
                   json={"Level": "Study", "Resources": [{"StudyInstanceUID": study_uid}], "Synchronous": True})

    def study_instances(self, study_uid: str) -> list[bytes]:
        ids = self._call("POST", "/tools/find",
                         json={"Level": "Instance", "Query": {"StudyInstanceUID": study_uid}}).json()
        return [self._call("GET", f"/instances/{i}/file").content for i in ids]

    def delete(self, sop_instance_uid: str, *, timeout: float | None = None) -> None:
        """從平台節點刪除一張影像；找不到視為已刪除。timeout：每個請求的逾時（不改客戶端預設的 30 秒）。"""
        extra = {"timeout": timeout} if timeout is not None else {}
        ids = self._call("POST", "/tools/find",
                         json={"Level": "Instance", "Query": {"SOPInstanceUID": sop_instance_uid}}, **extra).json()
        for i in ids:
            self._call("DELETE", f"/instances/{i}", **extra)


    # --- ReceiveNode ---
    def changes(self, since: int, limit: int) -> dict:
        return self._call("GET", "/changes", params={"since": since, "limit": limit}).json()

    def instance_metadata(self, orthanc_id: str) -> dict | None:
        try:
            return self._call("GET", f"/instances/{orthanc_id}/metadata", params={"expand": ""}).json()
        except OrthancError as exc:
            if "回應 404" in str(exc):
                return None
            raise

    def instance_file(self, orthanc_id: str) -> bytes:
        return self._call("GET", f"/instances/{orthanc_id}/file").content

    def pacs_aet(self) -> str | None:
        try:
            return self._call("GET", f"/modalities/{self.pacs_modality}/configuration").json().get("AET")
        except OrthancError:
            return None

    def receive_modalities(self) -> dict[str, dict]:
        found = self._call("GET", "/modalities", params={"expand": ""}).json()
        return {name: dict(cfg or {}) for name, cfg in found.items() if name.startswith(RECEIVE_PREFIX)}

    def put_receive_modality(self, name: str, aet: str, host: str) -> None:
        # AE Title＋來源主機（orthanc.json 開 DicomCheckModalityHost）；只允許 C-ECHO、C-STORE，不回答查詢與取像
        self._call("PUT", f"/modalities/{name}", json={"AET": aet, "Host": host, "Port": 104, **RECEIVE_PERMISSIONS})

    def delete_receive_modality(self, name: str) -> None:
        self._call("DELETE", f"/modalities/{name}")

    def study_tags(self, study_uid: str) -> dict[str, str]:
        found = self._call("POST", "/tools/find", json={"Level": "Study", "Expand": True,
                                                        "Query": {"StudyInstanceUID": study_uid}}).json()
        if not found:
            return {}
        tags = {**(found[0].get("PatientMainDicomTags") or {}), **(found[0].get("MainDicomTags") or {})}
        return {k: str(tags.get(k, "") or "") for k in _STUDY_TAGS}


def orthanc_from_env(env: Mapping[str, str]) -> OrthancClient | None:
    """ORTHANC_URL 未設定時回 None（影像端點回 503）。"""
    if not env.get("ORTHANC_URL"):
        return None
    return HttpOrthanc(env["ORTHANC_URL"], username=env.get("ORTHANC_USERNAME"),
                       password=env.get("ORTHANC_PASSWORD"),
                       pacs_modality=env.get("ORTHANC_PACS_MODALITY", "pacs"))
