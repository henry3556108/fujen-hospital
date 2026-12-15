import { useEffect, useState, type ReactNode } from 'react';
import { Pagination } from './Pagination';

/**
 * 前端分頁：API 一次回傳全部資料、清單又必須逐筆呈現時用（紀錄、歷史、逐檔結果…）。
 * 後端已支援分頁的清單請改用後端分頁，不要用這個。
 *
 *   const { rows, pager } = usePaged(jobs.data, { label: '匯入紀錄分頁' });
 *   rows.map(...)   // 只有目前這一頁
 *   {pager}         // 筆數超過一頁才出現
 */
export function usePaged<T>(
  items: readonly T[] | null | undefined,
  { pageSize: initialSize = 20, label = '分頁', pageSizeOptions = [10, 20, 50] }: { pageSize?: number; label?: string; pageSizeOptions?: number[] } = {},
): { rows: T[]; pager: ReactNode; page: number; setPage: (page: number) => void } {
  const all = items ?? [];
  const total = all.length;
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(initialSize);
  const pageCount = Math.max(1, Math.ceil(total / pageSize));

  // 資料變少（刪除、篩選）時不要停在空白頁
  useEffect(() => {
    if (page > pageCount) setPage(pageCount);
  }, [page, pageCount]);

  const current = Math.min(page, pageCount);
  const rows = all.slice((current - 1) * pageSize, current * pageSize);
  const pager =
    total > Math.min(pageSize, ...pageSizeOptions) ? (
      <Pagination
        page={current}
        pageSize={pageSize}
        total={total}
        onPageChange={setPage}
        onPageSizeChange={(size) => {
          setPageSize(size);
          setPage(1);
        }}
        pageSizeOptions={pageSizeOptions}
        label={label}
      />
    ) : null;
  return { rows, pager, page: current, setPage };
}
