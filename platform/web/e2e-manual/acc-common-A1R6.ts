import fs from 'node:fs';
import path from 'node:path';
import type { Scenario } from './kit';

// 第六輪 A1 組（一～四）小工具：每點開頭的「開始前」、範例檔複製。不改 kit.ts／其他組的 acc-common-*。

/** 交付用範例檔根目錄（只放合成資料；不可放權杖、密碼、私鑰） */
export const SAMPLE_ROOT = '/home/manager/fujen-prod/manual/交付/範例檔';

/** 「開始前」：放在操作步驟之前（每行一個項目） */
export function before(s: Scenario, lines: string[]) {
  s.section('開始前', lines.map((l) => `- ${l}`).join('\n'));
}

/** 把示範用的檔案（或資料夾）複製到 交付/範例檔/<小節>/<名稱>；回傳手冊寫法 `範例檔/<小節>/<名稱>` */
export function sample(sec: string, src: string, name = path.basename(src)) {
  const dst = path.join(SAMPLE_ROOT, sec, name);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
  return `範例檔/${sec}/${name}`;
}

/** 手冊寫法（不複製） */
export const sampleRef = (sec: string, name: string) => `範例檔（隨手冊交付）：\`範例檔/${sec}/${name}\``;

/** 清掉某小節的範例檔目錄（每次重拍前，避免留下上一次的舊檔） */
export function resetSamples(sec: string) {
  fs.rmSync(path.join(SAMPLE_ROOT, sec), { recursive: true, force: true });
}
