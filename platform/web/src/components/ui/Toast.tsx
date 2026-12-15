import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '../Icon';
import './ui.css';

/**
 * 浮動提示：固定在畫面右上（頂列下方），不受捲動位置影響，幾秒後自動消失。
 * 用在「動作完成」的通知，例如 SlideOver 儲存成功後關閉面板，再顯示「已儲存…」。
 * 錯誤不要用這個：錯誤要顯示在送出鈕旁邊（ApiErrorAlert），讓使用者能對照修改。
 *
 *   const [notice, setNotice] = useState<string | null>(null);
 *   <Toast message={notice} onClose={() => setNotice(null)} />
 */
export function Toast({
  message,
  onClose,
  tone = 'success',
  duration = 5000,
}: {
  /** null／空字串時不顯示 */
  message: string | null | undefined;
  onClose: () => void;
  tone?: 'success' | 'info' | 'warning';
  /** 自動消失的毫秒數；0 表示不自動消失 */
  duration?: number;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!message || duration <= 0) return;
    const t = window.setTimeout(() => onCloseRef.current(), duration);
    return () => window.clearTimeout(t);
  }, [message, duration]);

  if (!message) return null;
  return createPortal(
    <div className="ui-toast-region">
      <div className={`ui-toast ui-toast--${tone}`} role="status" aria-live="polite">
        <Icon name={tone} className="ui-toast__icon" />
        <span className="ui-toast__text">{message}</span>
        <button type="button" className="ui-icon-btn ui-toast__close" onClick={onClose} aria-label="關閉提示">
          <Icon name="close" />
        </button>
      </div>
    </div>,
    document.body,
  );
}
