-- 自動標註轉接服務（platform/autolabel/adapter）的服務帳號 autolabel 只能讀 DICOMweb：
-- 只允許 GET /dicom-web/...（QIDO-RS 查影像、WADO-RS 取序列），其他方法與 REST 路徑一律拒絕（403）。
-- Gateway（APISIX 的 dicomweb 路由，forward-auth 通過後才帶上 gateway 帳號）同樣只能 GET／HEAD /dicom-web/...：
-- 就算 Gateway 設定出錯或帳密外洩，也不能刪改影像、用 /tools/find 查整個節點、或登錄 modality 把影像送出去。
-- platform-api（平台後端）不受限制。Orthanc 內建的帳號沒有權限區分，所以用這個過濾器限制。
function IncomingHttpRequestFilter(method, uri, ip, username, httpHeaders)
  local dicomweb = string.sub(uri, 1, 11) == '/dicom-web/'
  if username == 'autolabel' then
    return method == 'GET' and dicomweb
  end
  if username == 'gateway' then
    return (method == 'GET' or method == 'HEAD') and dicomweb
  end
  return true
end
