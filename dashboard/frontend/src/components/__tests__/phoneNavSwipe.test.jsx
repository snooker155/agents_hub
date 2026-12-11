import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import {
  SWIPE_EDGE, SWIPE_MIN, SWIPE_MS, isOpeningSwipe, nextDrawer, useEdgeSwipe,
} from '../phoneNav';

// A swipe from the screen's left edge to the right opens a drawer: the
// page's own first (the list of chats, of workspaces), the app's menu on the
// next swipe, or at once on a page with no drawer of its own.

describe('the swipe that opens a drawer', () => {
  const from = { x: 10, y: 300, at: 0 };

  it('starts at the left edge, goes right and stays level', () => {
    expect(isOpeningSwipe(from, { x: 10 + SWIPE_MIN, y: 310, at: 200 })).toBe(true);
  });

  it('is not one from the middle of the screen (a sideways scroll)', () => {
    expect(isOpeningSwipe({ ...from, x: SWIPE_EDGE + 1 }, { x: 300, y: 300, at: 200 })).toBe(false);
  });

  it('is not one that is short, slanted, slow or leftwards', () => {
    expect(isOpeningSwipe(from, { x: 10 + SWIPE_MIN - 1, y: 300, at: 200 })).toBe(false);
    expect(isOpeningSwipe(from, { x: 200, y: 400, at: 200 })).toBe(false);
    expect(isOpeningSwipe(from, { x: 200, y: 300, at: SWIPE_MS + 1 })).toBe(false);
    expect(isOpeningSwipe({ ...from, x: 30 }, { x: 0, y: 300, at: 200 })).toBe(false);
    expect(isOpeningSwipe(null, { x: 200, y: 300, at: 200 })).toBe(false);
  });
});

describe('which drawer a swipe opens', () => {
  it('is the app\'s menu on a page with no drawer of its own', () => {
    expect(nextDrawer({ menuOpen: false, pageLead: null })).toBe('menu');
  });

  it('is the page\'s drawer first, and the menu once that is out', () => {
    expect(nextDrawer({ menuOpen: false, pageLead: { open: false } })).toBe('page');
    expect(nextDrawer({ menuOpen: false, pageLead: { open: true } })).toBe('menu');
  });

  it('is nothing when the menu is already out', () => {
    expect(nextDrawer({ menuOpen: true, pageLead: { open: false } })).toBeNull();
  });
});

describe('useEdgeSwipe', () => {
  function Host({ onSwipe, enabled }) {
    useEdgeSwipe(onSwipe, enabled);
    return null;
  }
  const swipe = (x0, x1, y1 = 300) => {
    fireEvent.touchStart(window, { touches: [{ clientX: x0, clientY: 300 }] });
    fireEvent.touchEnd(window, { changedTouches: [{ clientX: x1, clientY: y1 }] });
  };

  it('calls the handler on a swipe from the edge, and not on other touches', () => {
    const onSwipe = vi.fn();
    render(<Host onSwipe={onSwipe} enabled />);
    swipe(8, 160);
    expect(onSwipe).toHaveBeenCalledTimes(1);
    swipe(200, 360);     // from the middle
    swipe(8, 20);        // a tap that drifted
    swipe(8, 200, 500);  // a diagonal
    expect(onSwipe).toHaveBeenCalledTimes(1);
  });

  it('listens only while enabled', () => {
    const onSwipe = vi.fn();
    render(<Host onSwipe={onSwipe} enabled={false} />);
    swipe(8, 160);
    expect(onSwipe).not.toHaveBeenCalled();
  });
});
