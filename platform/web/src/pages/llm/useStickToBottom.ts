import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

/** 距離底部幾 px 以內算「在底部」：使用者往上捲超過這個距離，新內容就不再把畫面拉下去 */
export const STICK_THRESHOLD_PX = 64;

/**
 * 對話記錄自動捲到最新訊息（LLM Playground／Chat with Knowledge Base 等對話畫面共用）。
 *
 * - `listRef` 掛在對話清單上（.chat-log 有 max-height + overflow-y: auto，超過才自己捲）；
 *   `endRef` 掛在清單後面的空 div，用來讓整頁捲到看得到對話底部（對話還短、清單沒超出時是整頁在長）。
 * - `trigger`：對話內容變了就換一個值（例如則數＋回應中狀態的字串）。第一次載入不捲。
 * - 使用者送出訊息時呼叫 `follow()`：清單捲到底，整頁也跟著捲到對話底部，回答進來時繼續跟。
 * - 使用者往上捲清單（onScroll 判斷離底部太遠）就不再捲；
 *   送出後使用者自己把整頁往上捲，就不再捲整頁，直到下一次送出（往下捲不影響）。
 */
export function useStickToBottom<L extends HTMLElement = HTMLElement, E extends HTMLElement = HTMLDivElement>(trigger: string) {
  const listRef = useRef<L | null>(null);
  const endRef = useRef<E | null>(null);
  const stick = useRef(true);
  const pageFollow = useRef(false);
  // 記上一次的 trigger：StrictMode 開發模式會把 effect 跑兩次，trigger 沒變就不捲（第一次載入也不捲）
  const last = useRef(trigger);

  const onScroll = useCallback(() => {
    const el = listRef.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight <= STICK_THRESHOLD_PX;
  }, []);

  const follow = useCallback(() => {
    stick.current = true;
    pageFollow.current = true;
  }, []);

  // 使用者自己把整頁往上捲（滾輪、拖捲軸、觸控、鍵盤都算）＝不要再把頁面拉回對話底部。
  // 我們自己的 scrollIntoView 是即時捲動，捲完馬上記下新位置，之後的 scroll 事件就不會被當成使用者往上捲。
  const lastY = useRef(0);
  useEffect(() => {
    lastY.current = window.scrollY;
    const onWindowScroll = () => {
      const y = window.scrollY;
      if (y < lastY.current) pageFollow.current = false;
      lastY.current = y;
    };
    window.addEventListener('scroll', onWindowScroll, { passive: true });
    return () => window.removeEventListener('scroll', onWindowScroll);
  }, []);

  useLayoutEffect(() => {
    if (last.current === trigger) return;
    last.current = trigger;
    if (!stick.current) return;
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
    if (pageFollow.current) {
      endRef.current?.scrollIntoView?.({ block: 'nearest' });
      lastY.current = window.scrollY;
    }
  }, [trigger]);

  return { listRef, endRef, onScroll, follow };
}
