"""推論結果用 DICOM 檔頭分辨影像：同檔名的多張也分得出來；不是 DICOM 時回空字典。"""
from __future__ import annotations

import io

import numpy as np
import pydicom
from pydicom.dataset import FileDataset, FileMetaDataset
from pydicom.uid import ExplicitVRLittleEndian, generate_uid

import imagekit


def _dicom(accession: str, patient: str, **extra) -> bytes:
    meta = FileMetaDataset()
    meta.MediaStorageSOPClassUID = "1.2.840.10008.5.1.4.1.1.7"
    meta.MediaStorageSOPInstanceUID = generate_uid()
    meta.TransferSyntaxUID = ExplicitVRLittleEndian
    ds = FileDataset(None, {}, file_meta=meta, preamble=b"\0" * 128)
    ds.SOPClassUID, ds.SOPInstanceUID = meta.MediaStorageSOPClassUID, meta.MediaStorageSOPInstanceUID
    ds.AccessionNumber, ds.PatientID, ds.Modality = accession, patient, "CR"
    for key, value in extra.items():
        setattr(ds, key, value)
    ds.Rows = ds.Columns = 4
    ds.BitsAllocated, ds.BitsStored, ds.HighBit = 16, 16, 15
    ds.SamplesPerPixel, ds.PhotometricInterpretation, ds.PixelRepresentation = 1, "MONOCHROME2", 0
    ds.PixelData = np.zeros((4, 4), dtype="uint16").tobytes()
    buffer = io.BytesIO()
    pydicom.dcmwrite(buffer, ds, enforce_file_format=True)
    return buffer.getvalue()


def test_header_fields():
    header = imagekit.dicom_header(_dicom("ZZKY0001", "ZZKT0001", StudyDate="20261207", InstanceNumber=3))
    assert header == {"accession_number": "ZZKY0001", "patient_id": "ZZKT0001", "study_date": "20261207",
                      "modality": "CR", "instance_number": "3"}


def test_same_file_name_distinct_headers():
    a = imagekit.dicom_header(_dicom("ZZKY0001", "ZZKT0001"))
    b = imagekit.dicom_header(_dicom("ZZKY0002", "ZZKT0002"))
    assert a["accession_number"] != b["accession_number"]


def test_not_dicom_returns_empty():
    assert "accession_number" not in imagekit.dicom_header(b"\x89PNG\r\n\x1a\nnot a dicom")
    assert imagekit.dicom_header(b"") == {}
