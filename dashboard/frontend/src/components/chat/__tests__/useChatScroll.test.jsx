import { afterEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { useChatScroll } from '../useChatScroll';

// Every element a ResizeObserver is watching, and the callback that fires
// when one of them changes size.
const observed = new Set();
let fire = () => {};
class FakeResizeObserver {
  constructor(cb) { fire = cb; }
  observe(el) { observed.add(el); }
  disconnect() { observed.clear(); }
}

// A host like the flow chat: the content is mounted only once there are
// messages, a placeholder before that.
function Host({ messages }) {
  const { scrollerRef, contentRef, onScroll } = useChatScroll({ convId: 'c1', lastUserId: null, messages });
  return (
    <div ref={scrollerRef} onScroll={onScroll} data-testid="scroller">
      {messages.length ? <div ref={contentRef} data-testid="content">{messages.join(' ')}</div> : <p>empty</p>}
    </div>
  );
}

describe('useChatScroll', () => {
  afterEach(() => { vi.unstubAllGlobals(); observed.clear(); });

  it('follows content that appears after the first render', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const { rerender, getByTestId } = render(<Host messages={[]} />);
    rerender(<Host messages={['hi']} />);
    const content = getByTestId('content');
    expect(observed.has(content)).toBe(true);

    // The content grows (a view loaded): the scroller goes to its end.
    const scroller = getByTestId('scroller');
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 900 });
    fire();
    expect(scroller.scrollTop).toBe(900);
  });

  it('does not follow the room made for the assistant\'s mark: the transcript stays where it is', () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    const { getByTestId } = render(<Host messages={['hi']} />);
    const scroller = getByTestId('scroller');
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 900 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 400 });
    scroller.scrollTop = 500;
    // The mark comes: more room under the last message (ChatComposer sets it on the column).
    scroller.style.setProperty('--chat-mark-room', '116px');
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1016 });
    fire();
    expect(scroller.scrollTop).toBe(500);
    // Something else changes height afterwards (a view loaded): not at the end any more, so not followed.
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1100 });
    fire();
    expect(scroller.scrollTop).toBe(500);
    // The mark goes, the reader being at the end of what is left: followed again from there.
    scroller.style.removeProperty('--chat-mark-room');
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 900 });
    fire();
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 960 });
    fire();
    expect(scroller.scrollTop).toBe(960);
  });
});
