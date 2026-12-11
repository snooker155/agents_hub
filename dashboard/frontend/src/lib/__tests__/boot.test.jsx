import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  MAX_MS, SETTLE_MS, SPLASH_ID, armBoot, holdBoot, isBooting, resetBootForTests,
} from '../boot';
import PageLoader from '../../components/PageLoader';
import { I18nProvider } from '../../i18n';

// The start screen is an element of index.html; a test puts one in by hand.
function addSplash() {
  const el = document.createElement('div');
  el.id = SPLASH_ID;
  document.body.appendChild(el);
  resetBootForTests();
  return el;
}

const splash = () => document.getElementById(SPLASH_ID);

describe('the start screen', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    splash()?.remove();
    resetBootForTests();
    vi.useRealTimers();
  });

  it('is over from the start where the document has none', () => {
    resetBootForTests();
    expect(isBooting()).toBe(false);
    const release = holdBoot();
    armBoot();
    release();
    expect(isBooting()).toBe(false);
  });

  it('stays until the app has drawn itself, whatever is held', () => {
    addSplash();
    vi.advanceTimersByTime(SETTLE_MS * 10);
    expect(isBooting()).toBe(true);
    expect(splash()).not.toBeNull();
  });

  it('goes once nothing holds it, fading before it is removed', () => {
    addSplash();
    const release = holdBoot();
    armBoot();
    vi.advanceTimersByTime(SETTLE_MS * 10);
    expect(isBooting()).toBe(true);

    release();
    vi.advanceTimersByTime(SETTLE_MS - 1);
    expect(isBooting()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isBooting()).toBe(false);
    expect(splash().hasAttribute('data-leaving')).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(splash()).toBeNull();
  });

  it('is kept by a step that begins as the one before it ends', () => {
    addSplash();
    const first = holdBoot();
    armBoot();
    first();
    vi.advanceTimersByTime(SETTLE_MS - 1);
    const second = holdBoot();
    vi.advanceTimersByTime(SETTLE_MS * 10);
    expect(isBooting()).toBe(true);
    second();
    second();   // released twice: counted once
    vi.advanceTimersByTime(SETTLE_MS);
    expect(isBooting()).toBe(false);
  });

  it('goes after the limit even when something still holds it', () => {
    addSplash();
    holdBoot();
    armBoot();
    vi.advanceTimersByTime(MAX_MS - 1);
    expect(isBooting()).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isBooting()).toBe(false);
  });

  it('does not come back: a later hold is nothing', () => {
    addSplash();
    armBoot();
    vi.advanceTimersByTime(SETTLE_MS);
    expect(isBooting()).toBe(false);
    holdBoot();
    expect(isBooting()).toBe(false);
  });
});

describe('PageLoader while the app starts', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    splash()?.remove();
    resetBootForTests();
    vi.useRealTimers();
  });

  const draw = (props) => render(<I18nProvider><PageLoader {...props} /></I18nProvider>);

  it('holds the start screen and draws no loader of its own', () => {
    addSplash();
    armBoot();
    const view = draw({ size: 'lg' });
    expect(screen.queryByRole('status')).toBeNull();
    vi.advanceTimersByTime(SETTLE_MS * 10);
    expect(isBooting()).toBe(true);

    view.unmount();
    vi.advanceTimersByTime(SETTLE_MS);
    expect(isBooting()).toBe(false);
  });

  it('draws a small loader as ever, which holds nothing', () => {
    addSplash();
    armBoot();
    draw({ size: 'sm' });
    expect(screen.getByRole('status')).toBeTruthy();
    vi.advanceTimersByTime(SETTLE_MS);
    expect(isBooting()).toBe(false);
  });

  it('is the loader once the start screen is gone', () => {
    resetBootForTests();
    draw({ size: 'lg' });
    expect(screen.getByRole('status')).toBeTruthy();
  });

  it('waits a moment before it shows, whatever its size (.ah-wait, loader.css)', () => {
    resetBootForTests();
    ['lg', 'md', 'sm'].forEach((size) => {
      const view = draw({ size });
      expect(screen.getByRole('status').className).toContain('ah-wait');
      view.unmount();
    });
  });
});
