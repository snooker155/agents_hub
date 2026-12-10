import { act, render, renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { openAppMenu, useAppMenuOpener, useCurrentPhoneLead, usePhoneLead } from '../phoneNav';

// The button at the start of the phone's top bar: the app's menu, unless the
// page on the screen put a drawer of its own there (the Chat page's chats),
// which then opens the menu itself, over its own drawer.

describe('the phone top bar\'s leading button', () => {
  it('is the page\'s while the page is on the screen, the app\'s again once it is gone', () => {
    const { result } = renderHook(() => useCurrentPhoneLead());
    expect(result.current).toBeNull();
    const spec = { onClick: vi.fn(), label: 'Chats', icon: () => null };
    function Page() { usePhoneLead(spec); return null; }
    let page;
    act(() => { page = render(<Page />); });
    expect(result.current).toBe(spec);
    act(() => { page.unmount(); });
    expect(result.current).toBeNull();
  });

  it('takes no place for a page that asks for none', () => {
    const { result } = renderHook(() => useCurrentPhoneLead());
    function Page() { usePhoneLead(null); return null; }
    act(() => { render(<Page />); });
    expect(result.current).toBeNull();
  });

  it('opens the app\'s menu from the page', () => {
    const open = vi.fn();
    function Shell() { useAppMenuOpener(open); return null; }
    const shell = render(<Shell />);
    openAppMenu();
    expect(open).toHaveBeenCalledTimes(1);
    // With no shell on the screen there is nothing to open.
    shell.unmount();
    open.mockClear();
    openAppMenu();
    expect(open).not.toHaveBeenCalled();
  });
});
