// 每個 CSS 檔的大括號都要成對。少一個 } 時，建置會把後面所有規則當成巢狀選擇器，整個網站失去樣式，
// 單元測試（jsdom 不套用 CSS）看不出來，所以在這裡直接檢查原始檔。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..', '..', 'src');

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return cssFiles(path);
    return name.endsWith('.css') ? [path] : [];
  });
}

/** 傳回第一個不平衡處的說明；平衡則傳回 null。註解與字串內的括號不算。 */
export function braceProblem(css: string): string | null {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '').replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  let depth = 0;
  let line = 1;
  for (const ch of text) {
    if (ch === '\n') line += 1;
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    if (depth < 0) return `第 ${line} 行附近多了一個 }`;
  }
  return depth === 0 ? null : `檔案結尾還有 ${depth} 個 { 沒有關閉`;
}

describe('CSS 檔大括號成對', () => {
  it('偵測得到少了 } 的情況', () => {
    expect(braceProblem('.a { color: red; }')).toBeNull();
    expect(braceProblem('.a { color: red;\n.b { color: blue; }')).toMatch(/沒有關閉/);
    expect(braceProblem('.a { content: "}"; }')).toBeNull();
  });

  for (const file of cssFiles(SRC)) {
    it(relative(SRC, file), () => {
      expect(braceProblem(readFileSync(file, 'utf8'))).toBeNull();
    });
  }
});
