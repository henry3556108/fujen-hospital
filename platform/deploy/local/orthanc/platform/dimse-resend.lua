-- 設備重送平台已收過的影像（招標四-4）。
-- Orthanc 預設遇到已存在的 SOP Instance UID 直接丟掉（不呼叫任何 Lua、不記變更），平台就看不到這次接收。
-- orthanc.json 開 OverwriteInstances，讓每一張都經過這個過濾器；這裡再擋下所有已存在的影像，不存新檔：
-- 保留第一份，任何來源（DIMSE、平台 API 上傳／STOW-RS）都不能覆蓋別的專案正在用的影像（REST 回 Status FilteredOut、仍帶 ID）。
-- 經 DIMSE 收到的，在既有影像寫 PlatformResend 中繼資料（呼叫端 AE、來源 IP、送來檔案的病歷號／Accession／UID），
-- Orthanc 記一筆 UpdatedMetadata 變更；平台 API 輪詢 /changes 時依 AE＋IP 對應登記到專案或放待指派，並寫接收紀錄
-- （platform/api/app/imaging/receive.py）。設備端仍收到 C-STORE 成功。
function ReceivedInstanceFilter(dicom, origin, info)
  local sop = dicom['SOPInstanceUID']
  if sop == nil or sop == '' then
    return true
  end
  local existing = nil
  for _, r in ipairs(ParseJson(RestApiPost('/tools/lookup', sop))) do
    if r['Type'] == 'Instance' then
      existing = r['ID']
    end
  end
  if existing == nil then
    return true
  end
  if origin['RequestOrigin'] == 'DicomProtocol' then
    local note = {
      RemoteAET = origin['RemoteAet'] or '', RemoteIP = origin['RemoteIp'] or '', CalledAET = origin['CalledAet'] or '',
      PatientID = dicom['PatientID'] or '', AccessionNumber = dicom['AccessionNumber'] or '',
      StudyInstanceUID = dicom['StudyInstanceUID'] or '', SeriesInstanceUID = dicom['SeriesInstanceUID'] or '',
      SOPInstanceUID = sop, ReceivedAt = os.date('!%Y%m%dT%H%M%S')
    }
    RestApiPut('/instances/' .. existing .. '/metadata/PlatformResend', DumpJson(note, true))
  end
  return false
end
