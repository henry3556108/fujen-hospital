// @vitest-environment node
// 回歸：FHIR「流量監測與告警」的篩選表單同時是 ui-card（flex 直排）。沒有明確橫排時，欄位疊成一欄並擠在右側。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, '../../src/pages/fhir/fhir.css'), 'utf8');

describe('FHIR 流量告警篩選列版面', () => {
  it('the filter form lays its fields out in a row, overriding ui-card column direction', () => {
    const rule = /\.ui-card\.fhir-filter\s*\{([^}]*)\}/.exec(css);
    expect(rule).not.toBeNull();
    expect(rule![1]).toMatch(/flex-direction:\s*row/);
    expect(rule![1]).toMatch(/flex-wrap:\s*wrap/);
  });
});
