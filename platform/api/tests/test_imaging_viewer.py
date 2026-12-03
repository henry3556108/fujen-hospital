"""招標四-2／四-3：匯入的 NIfTI／ITK（.mha、.nrrd）影像逐切面檢視並疊上標註遮罩；makesense 方框對到 DICOM。"""
import base64
import gzip
import struct
import zlib

import numpy as np
import pytest

from app.imaging import volume
from app.imaging.formats import InvalidFile, parse_file
from app.permissions import AccountType
from imaging_support import (accession, make_makesense, member, orthanc, project, sop_uid, series_uid,  # noqa: F401
                             study_files, study_uid, upload)

DIMS = (6, 5, 3)          # x, y, z


@pytest.fixture(autouse=True)
def _fresh_cache():
    volume.cache.clear()
    yield
    volume.cache.clear()


def _image() -> np.ndarray:
    """(z, y, x)；值 = 100*z + 10*y + x，方便驗證切面與方向。"""
    z, y, x = np.meshgrid(*(np.arange(n) for n in reversed(DIMS)), indexing="ij")
    return (100 * z + 10 * y + x).astype(np.int16)


def _label() -> np.ndarray:
    a = np.zeros(tuple(reversed(DIMS)), dtype=np.uint8)
    a[1, 1:3, 2:4] = 1
    a[2, 0, 0] = 7
    return a


def nifti(arr: np.ndarray, *, gz=True, slope=1.0, inter=0.0, srow_xy=None) -> bytes:
    code = {np.dtype("int16"): 4, np.dtype("uint8"): 2, np.dtype("float32"): 16}[arr.dtype]
    hdr = bytearray(348)
    struct.pack_into("<i", hdr, 0, 348)
    struct.pack_into("<8h", hdr, 40, 3, *reversed(arr.shape), 1, 1, 1, 1)
    struct.pack_into("<h", hdr, 70, code)
    struct.pack_into("<h", hdr, 72, arr.dtype.itemsize * 8)
    struct.pack_into("<f", hdr, 108, 352.0)
    struct.pack_into("<2f", hdr, 112, slope, inter)
    if srow_xy:
        struct.pack_into("<h", hdr, 254, 1)                       # sform_code
        struct.pack_into("<4f", hdr, 280, srow_xy[0], 0, 0, 0)
        struct.pack_into("<4f", hdr, 296, 0, srow_xy[1], 0, 0)
        struct.pack_into("<4f", hdr, 312, 0, 0, 1, 0)
    hdr[344:348] = b"n+1\x00"
    data = bytes(hdr) + b"\x00" * 4 + arr.astype(arr.dtype.newbyteorder("<")).tobytes()
    return gzip.compress(data, mtime=0) if gz else data


def mha(arr: np.ndarray, *, compressed=False, matrix=None) -> bytes:
    etype = {np.dtype("int16"): "MET_SHORT", np.dtype("uint8"): "MET_UCHAR"}[arr.dtype]
    body = arr.tobytes()
    if compressed:
        body = zlib.compress(body)
    header = ("ObjectType = Image\nNDims = 3\nBinaryData = True\nBinaryDataByteOrderMSB = False\n"
              f"CompressedData = {compressed}\n"
              + (f"TransformMatrix = {matrix}\n" if matrix else "")
              + f"DimSize = {' '.join(map(str, reversed(arr.shape)))}\nElementType = {etype}\nElementDataFile = LOCAL\n")
    return header.encode() + body


def nrrd(arr: np.ndarray, *, encoding="raw", extra="", endian="little") -> bytes:
    ntype = {np.dtype("int16"): "short", np.dtype("uint8"): "uchar", np.dtype("float32"): "float"}[arr.dtype]
    header = (f"NRRD0004\n# comment\ntype: {ntype}\ndimension: {arr.ndim}\n"
              f"sizes: {' '.join(map(str, reversed(arr.shape)))}\nendian: {endian}\nencoding: {encoding}\n"
              f"key:=value\n{extra}\n")
    if encoding == "raw":
        body = arr.astype(arr.dtype.newbyteorder(">" if endian == "big" else "<")).tobytes()
    elif encoding == "gzip":
        body = gzip.compress(arr.astype(arr.dtype.newbyteorder("<")).tobytes())
    else:
        body = " ".join(str(v) for v in arr.ravel()).encode()
    return header.encode() + body


def _decode(payload) -> np.ndarray:
    raw = np.frombuffer(base64.b64decode(payload["pixels"]), dtype="<i2")
    return raw * payload["slope"] + payload["intercept"]


# ---------- .nrrd 匯入格式（招標四-3「ITK 標註 .mha／.nrrd」） ----------

@pytest.mark.parametrize("encoding", ["raw", "gzip", "text"])
def test_nrrd_parses_as_itk(encoding):
    parsed = parse_file("itk/case_001_label.nrrd", nrrd(_label(), encoding=encoding))
    assert (parsed.format, parsed.role, parsed.case, parsed.meta) == ("itk", "label", "case_001", {"dims": list(DIMS)})


@pytest.mark.parametrize("name,data,reason", [
    ("a_image.nhdr", b"NRRD0004\ntype: short\n", "nhdr"),
    ("a_image.nrrd", b"NRRD0004\ntype: short\ndimension: 3\n", "標頭不完整"),
    ("a_image.nrrd", b"P5 not nrrd\n\n", "NRRD 標頭錯誤"),
    ("a_image.nrrd", nrrd(_image())[:-7], "資料不完整"),
    ("a_image.nrrd", nrrd(_image(), encoding="gzip")[:-9], "解壓縮失敗"),
    ("a_image.nrrd", nrrd(_image(), extra="data file: a.raw\n"), "單檔"),
    ("a_image.nrrd", nrrd(_image()).replace(b"type: short", b"type: block"), "不支援"),
])
def test_nrrd_bad_files_rejected(name, data, reason):
    with pytest.raises(InvalidFile, match=reason):
        parse_file(name, data)


def test_nrrd_gzip_bomb_rejected():
    data = nrrd(np.zeros((64, 64, 64), dtype=np.int16), encoding="gzip")
    with pytest.raises(InvalidFile, match="超過上限"):
        parse_file("a_image.nrrd", data, max_decompressed=1000)


# ---------- 讀成陣列 ----------

@pytest.mark.parametrize("make", [
    lambda a: nifti(a), lambda a: nifti(a, gz=False), lambda a: mha(a), lambda a: mha(a, compressed=True),
    lambda a: nrrd(a), lambda a: nrrd(a, encoding="gzip"), lambda a: nrrd(a, encoding="text"),
    lambda a: nrrd(a, endian="big"),
])
def test_volume_readers_agree(make):
    name = {b"\x1f\x8b": "x.nii.gz", b"Ob": "x.mha", b"NR": "x.nrrd"}.get(make(_image())[:2], "x.nii")
    vol = volume.read_volume(name, make(_image()))
    assert vol.shape == (3, 5, 6)
    assert np.array_equal(vol.plane(2), _image()[2])


def test_orientation_flips_follow_direction_signs():
    a = _image()
    ras = volume.read_volume("x.nii.gz", nifti(a, srow_xy=(1.0, 1.0)))   # RAS：i 往右、j 往前
    assert (ras.flip_cols, ras.flip_rows) == (True, True)
    assert ras.plane(0)[0, 0] == a[0, -1, -1]
    las = volume.read_volume("x.nii.gz", nifti(a, srow_xy=(-1.0, -1.0)))
    assert (las.flip_cols, las.flip_rows) == (False, False)
    lps = volume.read_volume("x.mha", mha(a, matrix="1 0 0 0 1 0 0 0 1"))
    assert (lps.flip_cols, lps.flip_rows) == (False, False)
    rps = volume.read_volume("x.mha", mha(a, matrix="-1 0 0 0 1 0 0 0 1"))
    assert (rps.flip_cols, rps.flip_rows) == (True, False)
    nr = volume.read_volume("x.nrrd", nrrd(a, extra="space: right-anterior-superior\n"
                                                    "space directions: (1,0,0) (0,1,0) (0,0,3)\n"))
    assert (nr.flip_cols, nr.flip_rows) == (True, True)


def test_float_image_round_trips_through_int16():
    a = (np.random.default_rng(0).random(tuple(reversed(DIMS))) * 3.5 - 1).astype(np.float32)
    vol = volume.read_volume("x.nii.gz", nifti(a, slope=2.0, inter=10.0))
    got = _decode(vol.encode_plane(1)).reshape(5, 6)
    assert np.allclose(got, a[1] * 2 + 10, atol=1e-3)
    w = vol.window()
    assert w["width"] > 0 and 8 <= w["center"] <= 17


def test_view_size_limit():
    with pytest.raises(InvalidFile, match="網頁預覽上限"):
        volume.read_volume("x.nii", nifti(_image(), gz=False), limit=100)


# ---------- API ----------

def _upload_pair(client, h, pid, make, ext):
    upload(client, h, pid, [(f"case_001_image{ext}", make(_image())), (f"case_001_label{ext}", make(_label()))],
           kind="files")
    files = {f["filename"]: f for f in client.get(f"/api/projects/{pid}/imaging/files", headers=h).json()}
    return files[f"case_001_image{ext}"]["id"], files[f"case_001_label{ext}"]["id"]


@pytest.mark.parametrize("make,ext", [(nifti, ".nii.gz"), (mha, ".mha"), (nrrd, ".nrrd")])
def test_view_image_with_label_overlay(client, orthanc, project, member, make, ext):
    p = project()
    h = member("ra01", p)
    image_id, label_id = _upload_pair(client, h, p.id, make, ext)
    base = f"/api/projects/{p.id}/imaging/files"

    for fid in (image_id, label_id):   # 從影像或標註打開都看到同一組
        info = client.get(f"{base}/{fid}/view", headers=h).json()
        assert info["image"]["id"] == image_id and info["label_id"] == label_id
        assert (info["slices"], info["rows"], info["columns"]) == (3, 5, 6)
        assert [x["id"] for x in info["labels"]] == [label_id]

    r = client.get(f"{base}/{image_id}/slices/1", headers=h, params={"label_id": label_id}).json()
    assert np.array_equal(_decode(r).reshape(5, 6), _image()[1])
    mask = np.frombuffer(base64.b64decode(r["mask"]), dtype=np.uint8).reshape(5, 6)
    assert r["label_values"] == [1, 7]
    assert np.array_equal(mask, _label()[1])                         # 值 1 → 索引 1
    r2 = client.get(f"{base}/{image_id}/slices/2", headers=h, params={"label_id": label_id}).json()
    assert np.frombuffer(base64.b64decode(r2["mask"]), dtype=np.uint8)[0] == 2   # 值 7 → 索引 2

    plain = client.get(f"{base}/{image_id}/slices/0", headers=h).json()
    assert plain["mask"] is None
    assert client.get(f"{base}/{image_id}/slices/3", headers=h).status_code == 404


def test_view_errors(client, orthanc, project, member):
    p = project()
    h = member("ra01", p)
    upload(client, h, p.id, [("c2_image.nii.gz", nifti(_image())), ("c3_image.nii.gz", nifti(_image()))],
           kind="files")
    upload(client, h, p.id, [("c2_label.nii.gz", nifti(np.zeros((2, 2, 2), dtype=np.uint8)))], kind="files")
    upload(client, h, p.id, [("labels/c9.nii.gz", nifti(_label()))], kind="files")    # 沒有對應影像
    base = f"/api/projects/{p.id}/imaging/files"
    files = {f["filename"]: f["id"] for f in client.get(base, headers=h).json()}
    assert client.get(f"{base}/{files['labels/c9.nii.gz']}/view", headers=h).status_code == 409
    r = client.get(f"{base}/{files['c2_image.nii.gz']}/slices/0", headers=h,
                   params={"label_id": files["c2_label.nii.gz"]})
    assert r.status_code == 422 and "尺寸不同" in r.json()["detail"]
    r = client.get(f"{base}/{files['c3_image.nii.gz']}/slices/0", headers=h,
                   params={"label_id": files["c2_label.nii.gz"]})
    assert r.status_code == 400
    assert client.get(f"{base}/999999/view", headers=h).status_code == 404


def test_view_stays_in_project(client, orthanc, project, member):
    p1, p2 = project("P1"), project("P2")
    h1 = member("ra01", p1)
    h2 = member("ra02", p2)
    image_id, _ = _upload_pair(client, h1, p1.id, nifti, ".nii.gz")
    assert client.get(f"/api/projects/{p2.id}/imaging/files/{image_id}/view", headers=h2).status_code == 404
    assert client.get(f"/api/projects/{p1.id}/imaging/files/{image_id}/view", headers=h2).status_code in (403, 404)


def test_makesense_view_maps_boxes_to_dicom(client, orthanc, project, member, add_user):
    p = project()
    h = member("ra01", p)
    upload(client, h, p.id, study_files(1))
    upload(client, h, p.id, [("m1.json", make_makesense(1)), ("m2.json", make_makesense(2))], kind="files")
    files = {f["filename"]: f["id"] for f in client.get(f"/api/projects/{p.id}/imaging/files", headers=h).json()}
    info = client.get(f"/api/projects/{p.id}/imaging/files/{files['m1.json']}/view", headers=h).json()
    assert info["format"] == "makesense" and info["categories"] == ["nodule"]
    first = info["images"][0]
    assert first["sop_instance_uid"] == sop_uid(1, 1)
    assert first["study_instance_uid"] == study_uid(1) and first["series_instance_uid"] == series_uid(1)
    assert first["boxes"] == [{"label": "nodule", "box": [1.0, 1.0, 3.0, 3.0]}]    # COCO xywh → xyxy
    missing = client.get(f"/api/projects/{p.id}/imaging/files/{files['m2.json']}/view", headers=h).json()
    assert all(i["sop_instance_uid"] is None and "找不到" in i["note"] for i in missing["images"])

    # Accession Number 清單外的研究不給 UID（像素本來就取不到）
    _, admin = add_user("admin01", AccountType.ADMIN)
    client.put(f"/api/projects/{p.id}/imaging/accession-allowlist", headers=admin,
               json={"accession_numbers": [accession(2)]})
    hidden = client.get(f"/api/projects/{p.id}/imaging/files/{files['m1.json']}/view", headers=h).json()
    assert all(i["sop_instance_uid"] is None and "Accession" in i["note"] for i in hidden["images"])
    assert hidden["images"][0]["boxes"]
    # 「檔案與配對」列表也不露出清單外研究的 UID、Accession、描述
    listed = {f["filename"]: f for f in client.get(f"/api/projects/{p.id}/imaging/files", headers=h).json()}
    assert listed["m1.json"]["paired_studies"] == [] and listed["m1.json"]["paired_sop_instance_uids"] == []
    assert accession(1) not in str(listed) and study_uid(1) not in str(listed)
