import '../upload-env';
import { describe, expect, it } from 'vitest';
import { screen, within } from '@testing-library/react';
import { fixtureFile } from '../fixtures';
import { renderData as renderApp } from './imaging-render';

const STUDY1 = [1, 2, 3].map((s) => `imaging/study_0001/series_001/IM000${s}.dcm`);

async function importBundle(user: Awaited<ReturnType<typeof renderApp>>['user'], files: File[]) {
  const form = await screen.findByRole('form', { name: '從電腦上傳' });
  await user.upload(within(form).getByLabelText(/^加入檔案/), files);
  await user.click(await within(form).findByRole('button', { name: /^開始上傳（/ }));
  await within(form).findByRole('table', { name: '影像與標註檔匯入結果逐檔結果' });
  await user.click(within(form).getByRole('link', { name: '看檔案與配對' }));
  return screen.findByRole('table', { name: '檔案列表' });
}

describe('招標四-2／四-3 檔案與配對 → 檢視', () => {
  it('NIfTI 影像逐切面瀏覽並疊上配對的標註', async () => {
    const { user } = await renderApp('/data/imaging/import?source=bundle', 'ra01');
    const files = await importBundle(user, [fixtureFile('imaging/case01_image.nii.gz'), fixtureFile('imaging/case01_label.nii.gz')]);
    await within(files).findByRole('rowheader', { name: 'case01_label.nii.gz' });
    await user.click(within(files).getByRole('link', { name: '檢視 case01_image.nii.gz' }));

    await screen.findByRole('heading', { name: '檢視影像與標註' });
    expect(await screen.findByTestId('viewport')).toBeInTheDocument();
    expect(screen.getByLabelText('疊上的標註')).toHaveDisplayValue('case01_label.nii.gz');
    expect(screen.getByText('第 2 / 2 張')).toBeInTheDocument();
    expect(await screen.findByRole('list', { name: '圖例' })).toHaveTextContent('標註值 1');

    await user.click(screen.getByRole('button', { name: '上一張' }));
    expect(screen.getByText('第 1 / 2 張')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '上一張' })).toBeDisabled();
    expect(await screen.findByRole('img', { name: /第 1 \/ 2 張/ })).toBeInTheDocument();

    await user.click(screen.getByLabelText('顯示標註'));
    expect(screen.queryByRole('list', { name: '圖例' })).not.toBeInTheDocument();
    await user.selectOptions(screen.getByLabelText('疊上的標註'), '不疊標註');
    expect(screen.getByLabelText('顯示標註')).toBeDisabled();
  });

  it('未配對的標註沒有「檢視」；有影像的列有', async () => {
    const { user } = await renderApp('/data/imaging/import?source=bundle', 'ra01');
    const files = await importBundle(user, [fixtureFile('imaging/case01_label.nii.gz'), fixtureFile('imaging/case02_image.mha')]);
    await within(files).findByRole('rowheader', { name: 'case01_label.nii.gz' });
    expect(within(files).queryByRole('link', { name: '檢視 case01_label.nii.gz' })).not.toBeInTheDocument();
    expect(within(files).getByRole('link', { name: '檢視 case02_image.mha' })).toHaveAttribute('href', '/data/imaging/files/2');
  });

  it('makesense 檢視：每張影像對到 DICOM 的 Accession 與方框類別', async () => {
    const { user } = await renderApp('/data/imaging/import', 'ra01');
    const form0 = await screen.findByRole('form', { name: '從電腦上傳' });
    // makesense 靠來源路徑配對：帶資料夾路徑匯入 DICOM
    await user.upload(
      within(form0).getByLabelText(/^加入檔案/),
      STUDY1.map((p) => Object.defineProperty(fixtureFile(p), 'webkitRelativePath', { value: p.replace('imaging/', '') })),
    );
    await user.click(await within(form0).findByRole('button', { name: /^開始上傳（/ }));
    await within(form0).findByRole('table', { name: 'DICOM 匯入結果逐檔結果' });
    await user.click(screen.getByRole('button', { name: '再上傳一批' }));
    const files = await importBundle(user, [fixtureFile('imaging/study1_makesense.json')]);
    await user.click(await within(files).findByRole('link', { name: '檢視 study1_makesense.json' }));

    await screen.findByRole('heading', { name: '檢視影像與標註' });
    expect(await screen.findByText('ACC0001')).toBeInTheDocument();
    expect(screen.getByText('第 1 / 3 張')).toBeInTheDocument();
    expect(screen.getByRole('list', { name: '圖例' })).toHaveTextContent('nodule');
    await user.click(screen.getByRole('button', { name: '下一張' }));
    expect(screen.getByText('第 2 / 3 張')).toBeInTheDocument();
  });

  it('「檔案與配對」是影像區的分頁', async () => {
    const { user } = await renderApp('/data/imaging', 'ra01');
    await user.click(within(await screen.findByRole('navigation', { name: '影像分頁' })).getByRole('link', { name: '檔案與配對' }));
    expect(await screen.findByRole('heading', { name: '檔案與配對' })).toBeInTheDocument();
  });
});
