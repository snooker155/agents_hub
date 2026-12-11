import { Children, cloneElement, forwardRef, isValidElement, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal, X } from 'lucide-react';
import { PHONE_ROW_BLEED, PHONE_ROW_PAD, usePhone } from '../lib/phone';
import { useI18n } from '../i18n';
import { tabClass } from './tabClass';

// Tabs the pages share:
//
// - TabStrip: a row of tabs, one sideways-scrolling line on a phone.
// - tabClass (tabClass.js): the look of one tab in it, the open one on a
//   tinted background.
// - TabRow: a page's tab row with its controls on the right; the
//   controls drop under the tabs once the two no longer fit on one line.
// - PAGE_TABS: the class of a page's tab row, a bar at the foot of the screen
//   on a phone.
// - TAB_ROW_GAP: the space under a page's tab row, for a page that lays its
//   row out itself.
// - PaneTab: one segment of a switch set in a gray pill
//   (`inline-flex items-center gap-1 p-0.5 rounded-lg bg-gray-100`), for
//   the readings of one card.
// - ColumnTab: half of a sidebar card's header (`grid grid-cols-2
//   border-b`), the switch that is also the column's title.

// A page's own row of tabs (not a card's): on a phone its tabs are one solid
// block along the foot of the screen, cut into buttons by vertical lines,
// each with its icon over its name, within the thumb's reach; it floats over
// the page, which scrolls on under it (.ah-page-tabs in src/index.css). As
// many buttons as fit in a line (BAR_SLOTS); with more tabs than that the
// last is "More", which opens the rest as a sheet of blocks, and the open
// tab is always among the buttons. TabRow carries the class; a page that lays its row out itself puts
// it on its TabStrip.
export const PAGE_TABS = 'ah-page-tabs';
const BAR_SLOTS = 5;

// The tab a page marked as open (aria-current or aria-selected).
const isOpenTab = (el) => isValidElement(el)
  && (el.props['aria-current'] === 'page' || el.props['aria-selected'] === true || el.props['aria-selected'] === 'true');

function PhoneTabBar({ tabs, tag: Tag, className, setRef, rest }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const fits = tabs.length <= BAR_SLOTS;
  let shown = tabs;
  let more = [];
  if (!fits) {
    const keep = BAR_SLOTS - 1;
    shown = tabs.slice(0, keep);
    more = tabs.slice(keep);
    // The open tab is always among the blocks: from the sheet it takes the
    // last block's place, and that block's tab goes to the head of the sheet.
    const at = more.findIndex(isOpenTab);
    if (at >= 0) {
      const [openTab] = more.splice(at, 1);
      more.unshift(shown[keep - 1]);
      shown = [...shown.slice(0, keep - 1), openTab];
    }
  }
  return (
    <>
      <Tag ref={setRef} className={className} {...rest}>
        {shown}
        {!fits && (
          <button type="button" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open}
            data-testid="page-tabs-more" className={tabClass(false)}>
            <MoreHorizontal className="w-4 h-4" />
            {t('common.moreTabs')}
          </button>
        )}
      </Tag>
      {open && createPortal(
        <div className="fixed inset-0 z-[70] bg-black/40 flex items-end" onClick={() => setOpen(false)} data-testid="page-tabs-sheet">
          <div role="dialog" aria-label={t('common.moreTabs')} onClick={(e) => e.stopPropagation()}
            className="w-full max-h-[75vh] overflow-y-auto rounded-t-2xl bg-white shadow-xl pb-safe">
            <div className="flex items-center justify-between pl-4 pr-2 pt-3 pb-1">
              <h3 className="text-base font-semibold text-gray-900">{t('common.moreTabs')}</h3>
              <button type="button" onClick={() => setOpen(false)} title={t('common.close')} aria-label={t('common.close')}
                className="p-2 rounded-md text-gray-500 hover:bg-gray-100">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="ah-page-tabs-sheet">
              {more.map((tab) => (isValidElement(tab)
                ? cloneElement(tab, { onClick: (e) => { tab.props.onClick?.(e); setOpen(false); } })
                : tab))}
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

// A row of tabs has no line under it and no tab is underlined: the open tab
// stands on a tinted background (tabClass.js). What the tab shows starts this
// far below the row.
export const TAB_ROW_GAP = 'mb-4';

/** One of the two readings of a run. A switch rather than two panes, so the
    column belongs to whichever one you asked for — and set at the weight of
    the panel headings it replaced, since that is what it is: the title of what
    you are looking at, which happens to be clickable. */
export function PaneTab({ active, onClick, icon: Icon, label, badge = 0 }) {
  return (
    <button
      type="button" onClick={onClick}
      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-bold uppercase tracking-wide transition-colors ${
        active ? 'bg-white text-gray-800 shadow-sm' : 'text-gray-500 hover:text-gray-700'
      }`}
    >
      <Icon className={`w-3.5 h-3.5 ${active ? 'text-indigo-500' : 'text-gray-400'}`} />
      {label}
      {badge > 0 && (
        <span className="px-1.5 rounded-full bg-indigo-50 text-indigo-600 text-[10px] font-bold">
          {badge > 99 ? '99+' : badge}
        </span>
      )}
    </button>
  );
}


/** The sidebar card's header: the switch *is* the title, in two halves across
    the card's full width. A pill above the card plus a heading inside it named
    the same panel twice and left the card looking untitled — this is one
    header that happens to be clickable, which is what a tab is. */
export function ColumnTab({ active, onClick, icon: Icon, label }) {
  return (
    <button
      type="button" onClick={onClick}
      className={`flex items-center justify-center gap-1.5 px-3 py-3 text-xs font-bold uppercase tracking-wide transition-colors ${
        active
          ? 'bg-white text-gray-800'
          : 'bg-gray-50 text-gray-400 hover:text-gray-600 hover:bg-gray-100'
      }`}
    >
      <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-indigo-500' : 'text-gray-400'}`} />
      <span className="truncate">{label}</span>
    </button>
  );
}


// The tab a strip has open: the pages mark it with aria-current or
// aria-selected.
const ACTIVE_TAB = '[aria-current="page"], [aria-selected="true"]';

// The strip's edges fade where more tabs hide past them.
function fadeMask(left, right) {
  if (!left && !right) return undefined;
  const stops = `${left ? 'transparent 0, black 24px' : 'black 0'}, ${right ? 'black calc(100% - 24px), transparent 100%' : 'black 100%'}`;
  const mask = `linear-gradient(to right, ${stops})`;
  return { maskImage: mask, WebkitMaskImage: mask };
}

/** A row of tabs (each takes its look from tabClass). On a phone it is one line that scrolls sideways,
    its edges fading where more tabs hide, and the open tab is brought into
    view: wrapped, a page's tabs took several rows of the screen before any of
    its content. From sm up the tabs wrap onto a second line when they run out
    of room, unless `wrap` is off, when the strip scrolls there too. */
export const TabStrip = forwardRef(function TabStrip(
  { children, className = 'gap-1', wrap = true, as: Tag = 'nav', ...rest }, outerRef,
) {
  const ref = useRef(null);
  const activeRef = useRef(null);
  const [fade, setFade] = useState({ left: false, right: false });
  // A page's tabs on a phone: blocks along the foot of the screen.
  const phone = usePhone();
  const asBar = phone && String(className).split(/\s+/).includes(PAGE_TABS);

  const setRef = (el) => {
    ref.current = el;
    if (typeof outerRef === 'function') outerRef(el);
    else if (outerRef) outerRef.current = el;
  };

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    const measure = () => {
      const max = el.scrollWidth - el.clientWidth;
      const left = max > 1 && el.scrollLeft > 1;
      const right = max > 1 && el.scrollLeft < max - 1;
      setFade((f) => (f.left === left && f.right === right ? f : { left, right }));
    };
    // The open tab is kept in view. When it changes the strip moves only as
    // far as it must, not on every render, so a page that refreshes does not
    // pull the strip from under a finger. When the strip changes width (the
    // row drops its controls to a line of their own, the phone turns), it
    // goes back to the furthest left that still shows the open tab.
    const reveal = (resized = false) => {
      const tab = el.querySelector(ACTIVE_TAB);
      if (!tab || (!resized && tab === activeRef.current)) return;
      // Mid-relayout (a tab row making room for its controls) the strip can
      // be squeezed to nothing for a moment; it is placed once it has room.
      if (el.clientWidth < tab.offsetWidth) return;
      activeRef.current = tab;
      const start = tab.getBoundingClientRect().left - el.getBoundingClientRect().left + el.scrollLeft;
      const end = start + tab.offsetWidth;
      // A glimpse of the neighbouring tab, so the strip reads as scrollable.
      const lo = Math.max(0, end + 32 - el.clientWidth);
      const hi = Math.max(lo, start - 32);
      const next = resized ? lo : Math.min(Math.max(el.scrollLeft, lo), hi);
      if (Math.abs(next - el.scrollLeft) > 1) el.scrollLeft = next;
    };
    reveal();
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const observers = [];
    if (typeof ResizeObserver !== 'undefined') {
      const resize = new ResizeObserver(() => { reveal(true); measure(); });
      resize.observe(el);
      observers.push(resize);
    }
    // A change of tab is placed on the next frame, once the page has laid
    // out whatever the new tab brought with it.
    let frame = 0;
    const settle = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => { reveal(); measure(); });
    };
    if (typeof MutationObserver !== 'undefined') {
      const mutate = new MutationObserver(settle);
      mutate.observe(el, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-current', 'aria-selected'] });
      observers.push(mutate);
    }
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener('scroll', measure);
      observers.forEach((o) => o.disconnect());
    };
  }, [asBar]);

  if (asBar) {
    return (
      <PhoneTabBar tabs={Children.toArray(children)} tag={Tag} className={`${PAGE_TABS} ${rest.className || ''}`}
        setRef={setRef} rest={rest} />
    );
  }

  return (
    <Tag
      ref={setRef}
      style={fadeMask(fade.left, fade.right)}
      className={`flex overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [&>*]:shrink-0 [&>*]:whitespace-nowrap ${
        wrap ? 'sm:flex-wrap sm:overflow-visible' : ''} ${className}`}
      {...rest}
    >
      {children}
    </Tag>
  );
});


// The width a row's children ask for laid out on one line, whatever the row
// does with them now: stacked, the tabs wrap, so the row's own width says
// nothing about whether they would fit beside the controls.
function oneLineWidth(el) {
  const kids = [...el.children].filter((c) => c.offsetWidth > 0);
  if (!kids.length) return 0;
  const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
  return kids.reduce((sum, c) => sum + c.offsetWidth, 0) + gap * (kids.length - 1);
}

/** A page's tab row: the tabs on the left, the open tab's controls on the
    right, and a gap under both (TAB_ROW_GAP), with no line. When the screen is too narrow for the two,
    the controls move to a line of their own under the tabs, kept to the right, rather than
    squeezing the tabs into several short rows beside them. */
export function TabRow({ tabs, actions, navClassName = 'gap-1', className = '' }) {
  const rowRef = useRef(null);
  const navRef = useRef(null);
  const actionsRef = useRef(null);
  const [stacked, setStacked] = useState(false);
  const hasActions = !!actions;

  useLayoutEffect(() => {
    const row = rowRef.current;
    const nav = navRef.current;
    const act = actionsRef.current;
    if (!row || !nav || !act) { setStacked(false); return undefined; }
    const measure = () => {
      const controls = oneLineWidth(act);
      // Controls that render nothing yet (a toolbar portalled in later) leave
      // the tabs alone. 12 is the row's gap-3.
      setStacked(controls > 0 && oneLineWidth(nav) + 12 + controls > row.clientWidth);
    };
    measure();
    // Without ResizeObserver (jsdom) the row measures once and stays put.
    if (typeof ResizeObserver === 'undefined') return undefined;
    const resize = new ResizeObserver(measure);
    [row, nav, act].forEach((el) => resize.observe(el));
    // Controls come and go with the open tab, and once stacked they can
    // change width without anything here resizing.
    const mutate = new MutationObserver(measure);
    [nav, act].forEach((el) => mutate.observe(el, { childList: true, subtree: true, characterData: true }));
    return () => { resize.disconnect(); mutate.disconnect(); };
  }, [hasActions]);

  // On a phone the tabs scroll to the screen's edge (lib/phone.js).
  return (
    <div ref={rowRef} className={`${TAB_ROW_GAP} ${stacked ? '' : `flex items-end justify-between gap-3 ${PHONE_ROW_BLEED}`} ${className}`}>
      <div className={stacked ? PHONE_ROW_BLEED : 'min-w-0'}>
        <TabStrip ref={navRef} className={`${PAGE_TABS} ${navClassName} ${PHONE_ROW_PAD}`}>{tabs}</TabStrip>
      </div>
      {hasActions && (
        <div
          ref={actionsRef}
          className={stacked ? 'flex flex-wrap items-center justify-end gap-2 pt-2' : 'flex items-center gap-2 self-center shrink-0 max-sm:pr-4 sm:phone:pr-6'}
        >
          {actions}
        </div>
      )}
    </div>
  );
}
