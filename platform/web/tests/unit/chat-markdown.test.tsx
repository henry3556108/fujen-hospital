import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderMarkdown } from '../../src/pages/llm/markdown';

const html = (s: string) => renderToStaticMarkup(<>{renderMarkdown(s)}</>);

describe('renderMarkdown：LLM 回答', () => {
  it('表格轉成 table，表頭與每列都保留', () => {
    const out = html('**三、藥物怎麼吃**\n\n| 藥名 | 用途 | 怎麼吃 |\n| --- | --- | --- |\n| Furosemide | 依醫師指示 | 每天 1 次（早上） |\n| Apixaban | 依醫師指示 | 每天 2 次 |');
    expect(out).toContain('<strong>三、藥物怎麼吃</strong>');
    expect(out).toContain('<th scope="col">藥名</th>');
    expect((out.match(/<tr>/g) || []).length).toBe(3);
    expect(out).toContain('<td>每天 1 次（早上）</td>');
    expect(out).not.toContain('| ---');
  });
  it('缺格的列補空白格，不會錯位', () => {
    const out = html('| a | b | c |\n|---|---|---|\n| 1 | 2 |');
    expect(out).toContain('<td>1</td><td>2</td><td></td>');
  });
  it('「*   」開頭的條列與縮排子項目變成清單', () => {
    const out = html('*   **防護裝備：**\n    *   N95 口罩\n    *   戴手套');
    expect(out).toContain('<ul>');
    expect(out).toContain('<strong>防護裝備：</strong>');
    expect(out).toContain('margin-inline-start:1.25em');
    expect(out).not.toContain('*   ');
  });
  it('編號清單每點之間空一行時，號碼照模型寫的接續（不會全部變成 1.）', () => {
    const out = html('1. 疼痛\n\n2. 發燒\n\n3. 噁心');
    expect(out).toContain('<ol><li>疼痛</li></ol>');
    expect(out).toContain('<ol start="2"><li>發燒</li></ol>');
    expect(out).toContain('<ol start="3"><li>噁心</li></ol>');
  });
  it('只有直線、沒有分隔列的文字不當表格', () => {
    const out = html('A | B 兩者都可');
    expect(out).not.toContain('<table');
  });
  it('不產生 HTML：角括號照字面顯示', () => {
    const out = html('<img src=x onerror=alert(1)>\n\n| <b>x</b> |\n|---|\n| y |');
    expect(out).not.toContain('<img');
    expect(out).not.toContain('<b>');
    expect(out).toContain('&lt;img');
  });
});
