// 六-3「部分影像」研究清單（walk A2 #3）：只列所選標註資料集內的研究、依影像編號自然排序、可搜尋。
import { describe, expect, it } from 'vitest';
import { studyChoices } from '../../src/pages/training/SettingForm';

const all = [
  { study_instance_uid: '1.14', accession_number: 'ZZC0014', modalities: ['CR'], study_description: 'CHEST' },
  { study_instance_uid: '1.3', accession_number: 'ZZC0003', modalities: ['CR'], study_description: 'CHEST' },
  { study_instance_uid: '1.17', accession_number: 'ZZC0017', modalities: ['CR'], study_description: null },
  { study_instance_uid: '1.2', accession_number: 'ZZC2', modalities: [], study_description: null },
  { study_instance_uid: '1.10', accession_number: 'ZZC10', modalities: [], study_description: null },
  { study_instance_uid: '1.99', accession_number: null, modalities: [], study_description: null },
];

describe('studyChoices', () => {
  it('沒有選標註資料集：全部研究，依影像編號自然排序，沒有編號的放最後', () => {
    expect(studyChoices(all, null).map((s) => s.accession || s.uid)).toEqual(['ZZC2', 'ZZC0003', 'ZZC10', 'ZZC0014', 'ZZC0017', '1.99']);
  });

  it('選了標註資料集：只列資料集內的研究，並帶入檢查種類與說明', () => {
    const got = studyChoices(all, [
      { study_instance_uid: '1.14', accession_number: 'ZZC0014' },
      { study_instance_uid: '1.3', accession_number: 'ZZC0003' },
    ]);
    expect(got).toEqual([
      { uid: '1.3', accession: 'ZZC0003', modalities: 'CR', description: 'CHEST' },
      { uid: '1.14', accession: 'ZZC0014', modalities: 'CR', description: 'CHEST' },
    ]);
  });
});
