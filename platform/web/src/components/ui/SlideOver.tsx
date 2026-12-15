import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ConfirmDialog } from '../ConfirmDialog';
import { Icon } from '../Icon';
import { useUnsavedChanges } from '../unsaved';
import './ui.css';

const DEFAULT_DIRTY_MESSAGE = '這裡有還沒儲存的修改。';

// 開著的面板：面板裡再開面板時，Esc 只關最上面那一層（巢狀最深的；同深度取最後開的）。
// 子元件的 effect 比父元件早執行，所以不能只靠開啟順序，要看巢狀深度。
const openStack: { id: symbol; depth: number }[] = [];
const DepthContext = createContext(0);
const CloseContext = createContext<(() => void) | null>(null);

/**
 * 面板裡的「取消」等按鈕用：走跟 ✕／Esc／點遮罩一樣的關閉流程（有沒存的修改會先問）。
 *   const close = useSlideOverClose();  <button onClick={close}>取消</button>
 * 不在 SlideOver 裡時回傳 null。
 */
export function useSlideOverClose(): (() => void) | null {
  return useContext(CloseContext);
}

function isTop(id: symbol): boolean {
  let top: { id: symbol; depth: number } | undefined;
  for (const e of openStack) if (!top || e.depth >= top.depth) top = e;
  return top?.id === id;
}

/**
 * 從右滑出的面板：半透明遮罩、Esc／點遮罩／關閉鈕都會關閉、開啟時焦點移入、關閉後焦點回原處
 * （設計稿 A02「匯入資料」、數據管理逐筆詳情；點選列後的編輯表單、詳情一律用這個，不再放在頁面右欄）。
 * open 為 false 時不渲染。面板裡可以再開面板（掛在 body，Esc 只關最上層）。
 *
 * dirty 為 true（面板裡有還沒儲存的修改）時，三種關閉方式都會先問「還沒儲存，確定要關閉嗎？」；
 * 同時登記到 unsaved（切換專案、點側欄、關閉分頁也會提醒）。
 * 送出成功後要關閉時直接呼叫自己的關閉函式（不經過這裡的確認），再用 Toast 顯示結果。
 */
export function SlideOver({
  open,
  title,
  onClose,
  children,
  footer,
  width,
  closeOnBackdrop = true,
  dirty = false,
  dirtyMessage = DEFAULT_DIRTY_MESSAGE,
}: {
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  /** CSS 寬度，預設 28rem */
  width?: string;
  closeOnBackdrop?: boolean;
  /** 有還沒儲存的修改：關閉前先確認 */
  dirty?: boolean;
  /** 確認視窗的說明（例：「帳號設定還沒儲存。」） */
  dirtyMessage?: string;
}) {
  const id = useId();
  const depth = useContext(DepthContext) + 1;
  const panel = useRef<HTMLDivElement>(null);
  const [confirming, setConfirming] = useState(false);
  const state = useRef({ dirty, confirming, onClose });
  state.current = { dirty, confirming, onClose };

  useUnsavedChanges(open && dirty, dirtyMessage);

  // 關閉要求：有沒存的修改就先問
  const requestClose = () => {
    if (state.current.confirming) return;
    if (state.current.dirty) setConfirming(true);
    else state.current.onClose();
  };
  const requestRef = useRef(requestClose);
  requestRef.current = requestClose;

  useEffect(() => {
    if (!open) {
      setConfirming(false);
      return;
    }
    const before = document.activeElement as HTMLElement | null;
    const me = Symbol('slideover');
    openStack.push({ id: me, depth });
    panel.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      // 只有最上面那一層處理；確認視窗開著時 Esc 由它自己處理（等於「繼續編輯」）
      if (e.key !== 'Escape' || !isTop(me) || state.current.confirming) return;
      e.stopPropagation();
      requestRef.current();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      const i = openStack.findIndex((e) => e.id === me);
      if (i >= 0) openStack.splice(i, 1);
      if (before && document.contains(before)) before.focus();
    };
  }, [open, depth]);

  if (!open) return null;
  // 掛到 body：面板裡再開面板時不受外層 transform（滑入動畫）影響
  return createPortal(
    <div className="ui-slideover">
      <div
        className="ui-slideover__backdrop"
        data-testid="slideover-backdrop"
        onClick={closeOnBackdrop ? requestClose : undefined}
      />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={id}
        tabIndex={-1}
        className="ui-slideover__panel"
        style={width ? { width: `min(${width}, 100%)` } : undefined}
      >
        <div className="ui-slideover__head">
          <h2 id={id} className="ui-slideover__title">
            {title}
          </h2>
          <button type="button" className="ui-icon-btn" onClick={requestClose} aria-label="關閉">
            <Icon name="close" />
          </button>
        </div>
        <DepthContext.Provider value={depth}>
          <CloseContext.Provider value={requestClose}>
            <div className="ui-slideover__body">{children}</div>
            {footer && <div className="ui-slideover__footer">{footer}</div>}
          </CloseContext.Provider>
        </DepthContext.Provider>
      </div>
      {confirming && (
        <ConfirmDialog
          title="還沒儲存，確定要關閉嗎？"
          confirmLabel="不儲存，關閉"
          cancelLabel="繼續編輯"
          onConfirm={() => {
            setConfirming(false);
            onClose();
          }}
          onCancel={() => setConfirming(false)}
        >
          {dirtyMessage}關閉後，這次的修改不會保留。
        </ConfirmDialog>
      )}
    </div>,
    document.body,
  );
}
