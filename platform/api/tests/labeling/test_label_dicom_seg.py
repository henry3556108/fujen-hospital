"""G3-12：從網頁匯入 DICOM-SEG 為分割標註。"""
import io

import numpy as np
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.pixels import pack_bits
from pydicom.sequence import Sequence
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

from app.labeling.payloads import mask_from_rle
from app.models import AuditLog
from imaging_support import make_dicom, sop_uid, study_uid

SEG = "1.2.840.10008.5.1.4.1.1.66.4"


def make_seg(frames: list[tuple[int, str, np.ndarray]], labels: dict[int, str], *, size: int = 8,
             modality: str = "SEG") -> bytes:
    """frames：[(segment 編號, 參照影像 SOP UID, 遮罩 bool 陣列)]"""
    fm = FileMetaDataset()
    fm.MediaStorageSOPClassUID = SEG
    fm.MediaStorageSOPInstanceUID = generate_uid()
    fm.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = Dataset()
    ds.file_meta = fm
    ds.SOPClassUID, ds.SOPInstanceUID = SEG, fm.MediaStorageSOPInstanceUID
    ds.Modality = modality
    ds.SegmentationType = "BINARY"
    ds.StudyInstanceUID, ds.SeriesInstanceUID = generate_uid(), generate_uid()
    ds.Rows = ds.Columns = size
    ds.NumberOfFrames = len(frames)
    ds.SamplesPerPixel, ds.PhotometricInterpretation = 1, "MONOCHROME2"
    ds.BitsAllocated = ds.BitsStored = 1
    ds.HighBit, ds.PixelRepresentation = 0, 0
    segs = []
    for number, label in labels.items():
        s = Dataset()
        s.SegmentNumber, s.SegmentLabel = number, label
        segs.append(s)
    ds.SegmentSequence = Sequence(segs)
    per = []
    for number, sop, _ in frames:
        src = Dataset()
        src.ReferencedSOPInstanceUID = sop
        der = Dataset()
        der.SourceImageSequence = Sequence([src])
        ident = Dataset()
        ident.ReferencedSegmentNumber = number
        f = Dataset()
        f.DerivationImageSequence = Sequence([der])
        f.SegmentIdentificationSequence = Sequence([ident])
        per.append(f)
    ds.PerFrameFunctionalGroupsSequence = Sequence(per)
    ds.PixelData = pack_bits(np.stack([m.astype(np.uint8) for _, _, m in frames]).ravel())
    buf = io.BytesIO()
    ds.save_as(buf, enforce_file_format=True)
    return buf.getvalue()


def _box(x0, x1, size=8):
    m = np.zeros((size, size), dtype=bool)
    m[x0:x1, x0:x1] = True
    return m


def _post(client, lab, files, **form):
    return client.post(f"{lab.base}/import/dicom-seg", headers=lab.doctor,
                       files=[("files", (n, d, "application/dicom")) for n, d in files], data=form)


def test_import_merges_segments_per_image_and_maps_labels(client, lab, session):
    seg = make_seg([(1, sop_uid(1, 1), _box(0, 6)), (2, sop_uid(1, 1), _box(2, 4)), (2, sop_uid(1, 2), _box(1, 3)),
                    (1, "1.2.3.999", _box(0, 2))],
                   {1: "Liver", 2: "Mass"})
    r = _post(client, lab, [("SEG0001.dcm", seg)], mapping="Mass=tumor")
    assert r.status_code == 201, r.text
    body = r.json()
    assert (body["created"], body["updated"], body["skipped"], body["unmatched"], body["failed"]) == (2, 0, 0, 1, 0)
    assert body["labels"] == ["Liver", "tumor"]
    saved = {a["sop_instance_uid"]: a for a in
             client.get(f"{lab.base}/annotations", headers=lab.doctor, params={"source": "dicom_seg"}).json()}
    a = saved[sop_uid(1, 1)]
    assert a["status"] == "confirmed" and a["kind"] == "segmentation" and a["study_instance_uid"] == study_uid(1)
    names = a["payload"]["label_names"]
    mask = np.array(mask_from_rle(a["payload"]["rle"])).reshape(8, 8)
    assert mask[3, 3] == names["tumor"] and mask[5, 5] == names["Liver"] and mask[7, 7] == 0
    assert saved[sop_uid(1, 2)]["payload"]["label_names"] == {"background": 0, "tumor": 1}
    assert session.query(AuditLog).filter_by(action="annotation.dicom_seg_import").count() == 1

    # 重匯：內容相同 → 略過；只匯入 tumor → 第 1 張內容變了 → 更新，不重複建立
    again = _post(client, lab, [("SEG0001.dcm", seg)], mapping="Mass=tumor").json()
    assert (again["created"], again["updated"], again["skipped"]) == (0, 0, 2)
    only = _post(client, lab, [("SEG0001.dcm", seg)], mapping="Mass=tumor", only_mapped="true").json()
    assert (only["created"], only["updated"], only["skipped"]) == (0, 1, 1)
    rows = client.get(f"{lab.base}/annotations", headers=lab.doctor, params={"source": "dicom_seg"}).json()
    assert len(rows) == 2
    assert {r["sop_instance_uid"]: r["version"] for r in rows}[sop_uid(1, 1)] == 2


def test_rejects_non_seg_and_reports_per_file(client, lab):
    seg = make_seg([(1, sop_uid(2, 1), _box(0, 3))], {1: "Mass"})
    r = _post(client, lab, [("ct.dcm", make_dicom(2, 1)), ("bad.dcm", b"not dicom"), ("seg.dcm", seg)])
    assert r.status_code == 201, r.text
    body = r.json()
    assert (body["files"], body["files_ok"], body["failed"], body["created"]) == (3, 1, 2, 1)
    reasons = " ".join(e["reason"] for e in body["errors"])
    assert "不是 DICOM-SEG" in reasons and "不是可讀取的 DICOM 檔" in reasons


def test_bad_mapping_and_permission(client, lab):
    seg = make_seg([(1, sop_uid(1, 1), _box(0, 3))], {1: "Mass"})
    assert _post(client, lab, [("s.dcm", seg)], mapping="Mass").status_code == 422
    r = client.post(f"{lab.base}/import/dicom-seg", headers=lab.viewer,
                    files=[("files", ("s.dcm", seg, "application/dicom"))])
    assert r.status_code == 403
