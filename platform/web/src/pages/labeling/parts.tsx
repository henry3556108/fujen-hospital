// 標註頁共用的小元件：標籤選擇、評分、圖例、器官顯示篩選。
import { useId } from 'react';
import { ANNOTATION_COLOR_COUNT } from './colors';

export const DEFAULT_LABELS = ['nodule', 'lung', 'normal'];

/** 從既有標籤挑選，或輸入新的標籤。 */
export function LabelPicker({
  value,
  options,
  onChange,
  label = '標籤',
  ariaLabel,
}: {
  value: string;
  options: string[];
  onChange: (label: string) => void;
  label?: string;
  /** 畫面文字與輔助技術名稱不同時用（工作台畫面寫「標註類別」，名稱沿用「標籤」） */
  ariaLabel?: string;
}) {
  const id = useId();
  const listId = `${id}-options`;
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="input"
        aria-label={ariaLabel}
        placeholder="例如 normal、nodule"
        list={listId}
        value={value}
        maxLength={128}
        onChange={(e) => onChange(e.target.value)}
        aria-describedby={`${id}-hint`}
      />
      <datalist id={listId}>
        {options.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
      <span id={`${id}-hint`} className="field__hint">
        可從清單挑選，或直接輸入新標籤
      </span>
    </div>
  );
}

/** 1–5 分；再按一次目前的分數可以清除。 */
export function Rating({
  value,
  onChange,
  name,
  disabled,
  label,
}: {
  value: number | null;
  onChange: (rating: number | null) => void;
  name: string;
  disabled?: boolean;
  /** 整組的名稱；預設「{name} 的評分」 */
  label?: string;
}) {
  return (
    <fieldset className="rating" aria-label={label ?? `${name} 的評分`} data-rating={value ?? ''}>
      {[1, 2, 3, 4, 5].map((n) => (
        <button
          key={n}
          type="button"
          className="btn btn--small btn--secondary rating__option"
          aria-pressed={value === n}
          aria-label={`${n} 分`}
          disabled={disabled}
          onClick={() => onChange(value === n ? null : n)}
        >
          {n}
        </button>
      ))}
    </fieldset>
  );
}

/** 圖例：只列 labels（專案或這個研究實際用到的標籤，G3-08）；不給就列 colorOf 的全部。顏色仍依 colorOf，與畫面一致。 */
export function Legend({ colorOf, labels: only }: { colorOf: Record<string, number>; labels?: readonly string[] }) {
  const labels = (only ?? Object.keys(colorOf)).filter((l) => l in colorOf).sort();
  if (labels.length === 0) return null;
  return (
    <ul className="legend" aria-label="標籤顏色">
      {labels.map((l) => (
        <li key={l}>
          <span className={`legend__swatch legend__swatch--${((colorOf[l] - 1) % ANNOTATION_COLOR_COUNT) + 1}`} aria-hidden="true" />
          {l}
        </li>
      ))}
    </ul>
  );
}

export interface OrganCount {
  label: string;
  /** 這張影像上的像素數（以標註的像素格計） */
  pixels: number;
}

/** 器官顯示篩選：列出這張影像的分割標籤，按一下只顯示那個器官的顏色，可再按其他器官一起顯示。
 *  只影響畫面，不會改到標註內容。 */
export function OrganFilter({
  items,
  colorOf,
  only,
  onToggle,
  onShowAll,
}: {
  items: OrganCount[];
  colorOf: Record<string, number>;
  only: ReadonlySet<string> | null;
  onToggle: (label: string) => void;
  onShowAll: () => void;
}) {
  const id = useId();
  if (items.length === 0) return null;
  return (
    <div className="lb-field lb-organ-filter" role="group" aria-labelledby={`${id}-title`} aria-describedby={`${id}-hint`}>
      <span className="lb-field__label" id={`${id}-title`}>
        器官顯示
      </span>
      <p className="field__hint" id={`${id}-hint`}>
        點器官只顯示它的顏色，再點其他器官可一起顯示。只影響畫面，不會改到標註。
      </p>
      <div className="row-actions">
        <button type="button" className="btn btn--small btn--secondary" aria-pressed={only === null} onClick={onShowAll}>
          顯示全部
        </button>
        <span className="text-muted" data-testid="organ-filter-state" aria-live="polite">
          {only ? `只顯示：${[...only].sort().join('、')}` : `顯示全部 ${items.length} 個器官`}
        </span>
      </div>
      <ul className="lb-organ-filter__list" aria-label="這張影像的分割標籤">
        {items.map((it) => {
          const on = only?.has(it.label) ?? false;
          const dimmed = only !== null && !on;
          return (
            <li key={it.label}>
              <button
                type="button"
                className={`lb-organ-filter__item${dimmed ? ' lb-organ-filter__item--hidden' : ''}`}
                aria-pressed={on}
                onClick={() => onToggle(it.label)}
              >
                <span className={`legend__swatch legend__swatch--${(((colorOf[it.label] ?? 1) - 1) % ANNOTATION_COLOR_COUNT) + 1}`} aria-hidden="true" />
                <span className="lb-organ-filter__name">{it.label}</span>
                <span className="lb-organ-filter__count">{it.pixels > 0 ? `${it.pixels.toLocaleString('zh-TW')} 像素` : '這張沒有'}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function formatDate(yyyymmdd: string): string {
  return /^\d{8}$/.test(yyyymmdd) ? `${yyyymmdd.slice(0, 4)}-${yyyymmdd.slice(4, 6)}-${yyyymmdd.slice(6)}` : yyyymmdd;
}
