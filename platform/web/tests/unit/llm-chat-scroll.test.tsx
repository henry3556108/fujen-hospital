import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { server } from '../../src/mocks/server';
import { renderApp } from '../render';

// jsdom 沒有版面：自己給對話清單一個捲動幾何（內容高度可變、可視高度 300）
function fakeGeometry(el: HTMLElement) {
  const g = { scrollHeight: 1000 };
  Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => g.scrollHeight });
  Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 300 });
  return g;
}

/** jsdom 的 window.scrollY 固定 0：測試自己設定頁面捲動位置 */
function setPageY(y: number) {
  Object.defineProperty(window, 'scrollY', { configurable: true, value: y });
}

/** 回覆要等 release() 才回來，模擬模型回應中 */
function gatedChat() {
  let release: () => void = () => {};
  server.use(
    http.post('*/api/projects/:pid/llm/chat', async ({ request }) => {
      const b = (await request.json()) as { message: string };
      await new Promise<void>((r) => (release = r));
      return HttpResponse.json({
        session_id: 7, mode: 'free', model: 'fake-llm-small',
        message: { id: 1, role: 'assistant', content: `答：${b.message}`, sources: [], call_id: 1 }, call_id: 1, latency_ms: 1,
      });
    }),
  );
  return { release: () => release() };
}

async function type(user: Awaited<ReturnType<typeof renderApp>>['user'], text: string) {
  const form = await screen.findByRole('form', { name: '送出訊息' });
  await user.type(within(form).getByLabelText('訊息'), text);
  await user.click(within(form).getByRole('button', { name: '送出' }));
}

describe('LLM Playground 對話自動捲到最新訊息', () => {
  it('scrolls the message list to the bottom on send and when the answer arrives', async () => {
    const gate = gatedChat();
    const { user } = await renderApp('/llm/chat', 'ca01');
    const log = await screen.findByRole('list', { name: '對話內容' });
    const g = fakeGeometry(log);

    await type(user, '第一題');
    await within(log).findByText('第一題');
    expect(log.scrollTop).toBe(1000);

    g.scrollHeight = 1600; // 回答比較長
    gate.release();
    await within(log).findByText('答：第一題');
    expect(log.scrollTop).toBe(1600);
  });

  it('does not yank the user down while they read earlier messages, but a new send always scrolls', async () => {
    const gate = gatedChat();
    const { user } = await renderApp('/llm/chat', 'ca01');
    const log = await screen.findByRole('list', { name: '對話內容' });
    const g = fakeGeometry(log);

    await type(user, '第一題');
    await within(log).findByText('第一題');
    expect(log.scrollTop).toBe(1000);

    // 等回答時往上捲回去看舊訊息
    log.scrollTop = 100;
    fireEvent.scroll(log);
    g.scrollHeight = 1600;
    gate.release();
    await within(log).findByText('答：第一題');
    expect(log.scrollTop).toBe(100);

    // 再送出第二題：一定捲到底
    g.scrollHeight = 2000;
    await type(user, '第二題');
    await within(log).findByText('第二題');
    expect(log.scrollTop).toBe(2000);
    gate.release();
    await within(log).findByText('答：第二題');
  });

  afterEach(() => {
    delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    setPageY(0);
  });

  it('keeps the page following the conversation after a send (short log grows the page), not on mount', async () => {
    const spy = vi.fn();
    HTMLElement.prototype.scrollIntoView = spy;
    const gate = gatedChat();
    const { user } = await renderApp('/llm/chat', 'ca01');
    const log = await screen.findByRole('list', { name: '對話內容' });
    fakeGeometry(log);
    expect(spy).not.toHaveBeenCalled();

    await type(user, '第一題');
    await within(log).findByText('第一題');
    expect(spy).toHaveBeenCalledTimes(1);

    gate.release();
    await within(log).findByText('答：第一題');
    expect(spy).toHaveBeenCalledTimes(2); // 回答進來，頁面也跟著捲到對話底部
  });

  it('stops moving the page once the user scrolls the page up after sending', async () => {
    const spy = vi.fn();
    HTMLElement.prototype.scrollIntoView = spy;
    const gate = gatedChat();
    const { user } = await renderApp('/llm/chat', 'ca01');
    const log = await screen.findByRole('list', { name: '對話內容' });
    fakeGeometry(log);

    await type(user, '第一題');
    await within(log).findByText('第一題');
    expect(spy).toHaveBeenCalledTimes(1);

    setPageY(400); // 使用者往下捲（拖捲軸、觸控都一樣）不影響
    fireEvent.scroll(window);
    setPageY(150); // 使用者往上捲整頁
    fireEvent.scroll(window);
    gate.release();
    await within(log).findByText('答：第一題');
    expect(spy).toHaveBeenCalledTimes(1);

    await type(user, '第二題'); // 再送出：頁面又會跟
    await within(log).findByText('第二題');
    expect(spy).toHaveBeenCalledTimes(2);
    gate.release();
    await within(log).findByText('答：第二題');
  });

  it('scrolling the page down after sending does not stop the page from following', async () => {
    const spy = vi.fn();
    HTMLElement.prototype.scrollIntoView = spy;
    const gate = gatedChat();
    const { user } = await renderApp('/llm/chat', 'ca01');
    const log = await screen.findByRole('list', { name: '對話內容' });
    fakeGeometry(log);

    await type(user, '第一題');
    await within(log).findByText('第一題');
    setPageY(300);
    fireEvent.scroll(window);
    gate.release();
    await within(log).findByText('答：第一題');
    expect(spy).toHaveBeenCalledTimes(2);
  });
});
