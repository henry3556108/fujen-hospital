import { expect, test } from '@playwright/test';
import { SIDE, sideNav } from '../e2e-acceptance/helpers';
import { B, MANUAL, P_IMG, flat, saveEvidence, sh, withImporter, type Cmd } from './acc-common-B';
import { startScenario } from './kit';

// 四-4（ra01）：DICOMweb。鏡頭外以 ra01 登入（批次匯入程式的 device-code 登入，token 只在暫存檔、指令中以 $TOKEN 代入、結束即登出刪除），
// 用 curl 經平台 Gateway 做 QIDO-RS 查詢與 STOW-RS 上傳，存成 evidence/04/p04-04_C2.txt。
// 鏡頭前：專案影像清單（QIDO 查到的研究）與「從影像儲傳系統取得」（向 PACS 查詢取像的位置；正式機 PACS 為佔位設定，不送查詢）。
const STOW_DIR = `${B.fmt}/../dicom-STOW/ZZB0202`;

test('P04-04 DICOM 通訊協定（DICOMweb 與 PACS 取像）', async ({ browser }) => {
  test.setTimeout(15 * 60_000);
  const s = await startScenario(browser, { id: 'P04-04', title: 'DICOM 通訊協定：DICOMweb 查詢與 PACS 取像', role: 'ra01', manual: MANUAL, project: P_IMG });
  const p = s.page;

  const cmds: Cmd[] = [];
  const TOK = 'TOKEN=$(jq -r .access_token "$IMPORTER_TOKEN_FILE")';
  const CURL = 'curl -sS --cacert "$SSL_CERT_FILE"';
  const log = await withImporter(s.ctx, () => {
    const me = sh(`${TOK}; ${CURL} -H "Authorization: Bearer $TOKEN" https://192.168.1.97/api/me | jq '{username, projects: [.projects[] | select(.name=="${P_IMG}") | {id, name}]}'`);
    cmds.push(me);
    const pid = /"id": (\d+)/.exec(me.out)?.[1];
    if (!pid) throw new Error(`找不到專案 id：${me.out}`);
    const base = `https://192.168.1.97/dicomweb/projects/${pid}`;
    const pick = `jq -c 'if type=="array" then .[] else . end | {AccessionNumber: .["00080050"].Value[0], StudyDescription: .["00081030"].Value[0], StudyDate: .["00080020"].Value[0], ModalitiesInStudy: .["00080061"].Value, StudyInstanceUID: .["0020000D"].Value[0]}'`;
    // QIDO-RS 只接受 ?StudyInstanceUID=<單一 UID>（Gateway 授權規則）；先用平台 API 找到研究 UID
    const rest = sh(`${TOK}; ${CURL} -H "Authorization: Bearer $TOKEN" "https://192.168.1.97/api/projects/${pid}/imaging/studies?study_description=BRAIN" | jq -c '.[] | {accession_number, study_description, study_instance_uid}'`);
    cmds.push(rest);
    const uid = /"study_instance_uid":"([\d.]+)"/.exec(rest.out)?.[1];
    if (!uid) throw new Error(`找不到研究：${rest.out}`);
    cmds.push(sh(`${TOK}; ${CURL} -H "Authorization: Bearer $TOKEN" -H "Accept: application/dicom+json" "${base}/studies?StudyInstanceUID=${uid}" | ${pick}`));
    cmds.push(sh(`${TOK}; ${CURL} -H "Authorization: Bearer $TOKEN" -H "Accept: application/dicom+json" "${base}/studies/${uid}/series" | jq -c '.[] | {Modality: .["00080060"].Value[0], SeriesDescription: .["0008103E"].Value[0], NumberOfSeriesRelatedInstances: .["00201209"].Value[0]}'`));
    cmds.push(sh(`${TOK}; ${CURL} -H "Authorization: Bearer $TOKEN" -H "Accept: application/dicom+json" "${base}/studies/${uid}/metadata" | jq -c '.[] | {SOPInstanceUID: .["00080018"].Value[0], InstanceNumber: .["00200013"].Value[0], Rows: .["00280010"].Value[0], Columns: .["00280011"].Value[0]}'`));
    // STOW-RS：multipart/related 上傳 3 張合成影像
    cmds.push(sh([
      'B=zzb-stow-boundary; BODY=$(mktemp)',
      `for f in ${STOW_DIR}/*.dcm; do printf -- "--%s\\r\\nContent-Type: application/dicom\\r\\n\\r\\n" "$B" >> "$BODY"; cat "$f" >> "$BODY"; printf "\\r\\n" >> "$BODY"; done; printf -- "--%s--\\r\\n" "$B" >> "$BODY"`,
      `${TOK}; ${CURL} -i -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: multipart/related; type=\\"application/dicom\\"; boundary=$B" -H "Accept: application/dicom+json" --data-binary @"$BODY" "${base}/studies" | head -c 1500; echo; rm -f "$BODY"`,
    ].join('; ')));
  });
  log.splice(1, 0, ...cmds);
  saveEvidence('04', 'p04-04_C2.txt', log);
  console.log(`[P04-04] C2：\n${log.map((c) => `$ ${c.cmd.slice(0, 120)}\n${c.out.slice(0, 400)}`).join('\n')}`);

  s.section('說明', [
    '平台的 DICOM 節點 AE Title 為 PLATFORM、DIMSE 埠 4242（在叢集內），可接收儀器或 PACS 以 C-STORE 送入的影像；平台網頁「從影像儲傳系統取得」以 C-FIND 查詢、C-MOVE 取回院內 PACS 的影像並記入目前專案。',
    'DICOMweb：平台 Gateway 提供 `https://<平台網址>/dicomweb/projects/<專案 ID>/`，以登入帳號的權杖查詢（QIDO-RS）與取像（WADO-RS），只回傳該專案內的影像。指令與完整輸出見下方。',
  ].join('\n\n'));
  await s.step('按左側選單的「數據管理」', sideNav(p).getByRole('link', { name: SIDE.data, exact: true }), 'click');
  const list = p.getByRole('table', { name: '影像清單' });
  await expect(list).toContainText('ZZB0001');
  await s.step('影像清單：DICOMweb 查得到的就是這些研究', list, undefined, { zoom: false });
  await s.step('按「匯入資料」', p.getByRole('link', { name: '匯入資料', exact: true }), 'click');
  const btn = p.getByRole('list', { name: '資料來源' }).getByRole('button', { name: /^從影像儲傳系統取得/ });
  await s.step('資料來源選「從影像儲傳系統取得」', btn, 'click');
  const pacs = p.getByRole('form', { name: '查詢 PACS' });
  await expect(pacs).toBeVisible();
  await s.step('查詢條件：Modality、Accession Number 等', pacs, undefined, {
    zoom: false,
    detail: '按「查詢」後列出 PACS 上符合的研究，按「取回」把影像取到平台並加入目前專案。',
  });
  console.log(`[P04-04] PACS 面板：${flat(await pacs.innerText()).slice(0, 200)}`);
  await s.finish();
});
