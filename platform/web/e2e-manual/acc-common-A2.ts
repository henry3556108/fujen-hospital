import fs from 'node:fs';
import { B, genDicom } from './acc-common-B';

// 組 A（第二輪重拍，四-2／四-3）：批次匯入程式用的資料夾，每次執行重新產生（DICOM 新 UID 2.25.<uuid4>、makesense 對到這次的 DICOM）。

/** makesense（COCO）JSON：方框在第 2、3 張（合成病灶的位置），file_name 寫「<Accession>/IM_00n.dcm」 */
export function makesenseJson(acc: string, n = 4) {
  return JSON.stringify({
    info: { description: 'makesense export (synthetic)' },
    images: Array.from({ length: n }, (_, k) => ({ id: k + 1, file_name: `${acc}/IM_${String(k + 1).padStart(3, '0')}.dcm`, width: 128, height: 128 })),
    annotations: [2, 3].map((id) => ({ id, image_id: id, category_id: 1, bbox: [30, 52, 16, 16], area: 256, iscrowd: 0, segmentation: [] })),
    categories: [{ id: 1, name: 'nodule', supercategory: '' }],
  });
}

/**
 * 建批次匯入資料夾：
 * - DICOM/<acc>/IM_001..004.dcm（新 UID）＋ makesense/<msName>.json（對到這個研究）
 * - copy：要一起放的 NIfTI／ITK 子資料夾（來源資料夾 → 目的子資料夾名）
 * - nrrd：另做一組 .nrrd（改檔名與註解，內容與網頁示範的 nr01 不同檔）
 */
export function buildBatch(root: string, acc: string, msName: string, copy: [string, string, RegExp?][], nrrd?: string) {
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(`${root}/makesense`, { recursive: true });
  const g = genDicom(`${root}/DICOM/${acc}`, acc, 4);
  if (g.code) throw new Error(g.out);
  fs.writeFileSync(`${root}/makesense/${msName}.json`, makesenseJson(acc));
  for (const [src, dst, re] of copy) {
    fs.mkdirSync(`${root}/${dst}`, { recursive: true });
    for (const f of fs.readdirSync(`${B.fmt}/${src}`).filter((n) => !re || re.test(n))) fs.copyFileSync(`${B.fmt}/${src}/${f}`, `${root}/${dst}/${f}`);
  }
  if (nrrd) {
    fs.mkdirSync(`${root}/NRRD`, { recursive: true });
    for (const role of ['image', 'label']) {
      const buf = fs.readFileSync(`${B.fmt}/NRRD/zzb_nr01_${role}.nrrd`);
      const i = buf.indexOf('\n\n');
      const head = buf.subarray(0, i).toString('latin1').replace('# synthetic phantom', `# synthetic phantom ${nrrd}`);
      fs.writeFileSync(`${root}/NRRD/zzb_${nrrd}_${role}.nrrd`, Buffer.concat([Buffer.from(head, 'latin1'), buf.subarray(i)]));
    }
  }
}

/** 資料夾內容（相對路徑，排序），寫進 C 檔 */
export function listTree(root: string): string {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const n of fs.readdirSync(d).sort()) {
      const p = `${d}/${n}`;
      if (fs.statSync(p).isDirectory()) walk(p, `${rel}${n}/`);
      else out.push(`${rel}${n}`);
    }
  };
  walk(root, '');
  return out.join('\n');
}
