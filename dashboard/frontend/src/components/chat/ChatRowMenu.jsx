import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, FolderInput, Pencil, Trash2 } from 'lucide-react';

// An item is marked under the pointer and, for the keyboard, while it holds a
// visible focus. Only with classes the dark theme repaints (theme.css): it has
// no counterpart for `focus:bg-*` or an `!important` utility, which would show
// as a white row there.
const ITEM = 'w-full flex items-center gap-2 px-3 py-2 text-sm text-left focus:outline-none focus-visible:bg-indigo-50';
const PLAIN = `${ITEM} text-gray-700 hover:bg-gray-100`;
const PANEL = 'fixed z-[70] w-56 max-w-[calc(100vw-1rem)] py-1 rounded-xl border border-gray-200 bg-white shadow-lg';
// The gap between the button and the menu and between the two menus, and
// between a menu and the window's edge.
const GAP = 4;
const EDGE = 8;

/**
 * The menu behind a chat row's three dots: rename, move to a project, delete.
 * Drawn over the page (a portal) beside the button that opened it, under it or
 * above it where there is no room below, since the list it belongs to scrolls
 * and would cut it off. "Move to project" opens the projects in a second menu
 * at its side (the right, or the left where the right has no room), the
 * chat's own marked, with "No project" first; the first menu stays as it is.
 * The pointer opens it by resting on the item, the keyboard with Enter or the
 * right arrow, and the left arrow or Escape goes back.
 *
 * An action the chat does not have is left out: pass no `onRename` for a copy
 * that is read only, no `onMove` where the projects listed are not the chat's
 * workspace's.
 *
 * @param {object} props
 * @param {Element} props.anchor      the button that opened the menu.
 * @param {string|null} props.projectId  the chat's project.
 * @param {object[]} props.projects   `{ id, name }` to move the chat between.
 * @param {Function} [props.onRename]
 * @param {Function} [props.onMove]   called with a project's id, '' for none.
 * @param {Function} props.onDelete   called with the click's event.
 * @param {Function} props.onClose    `(byKeyboard)`: true when Escape closed it.
 * @param {Function} props.t
 */
export default function ChatRowMenu({ anchor, projectId, projects, onRename, onMove, onDelete, onClose, t }) {
  // The projects' menu: false, or how it was opened ('pointer', 'keys'), which
  // decides whether the focus moves into it.
  const [picking, setPicking] = useState(false);
  const [place, setPlace] = useState(null);
  const [sidePlace, setSidePlace] = useState(null);
  const ref = useRef(null);
  const mainRef = useRef(null);
  const sideRef = useRef(null);
  const moveRef = useRef(null);

  // Its right edge under the button's; above the button when it would run off
  // the bottom.
  useLayoutEffect(() => {
    const box = mainRef.current.getBoundingClientRect();
    const button = anchor.getBoundingClientRect();
    const below = button.bottom + GAP;
    const top = below + box.height <= window.innerHeight - EDGE
      ? below : Math.max(EDGE, button.top - GAP - box.height);
    const left = Math.min(Math.max(EDGE, button.right - box.width), window.innerWidth - EDGE - box.width);
    setPlace({ top, left });
  }, [anchor]);
  // The focus goes in once the menu is placed and shown (a hidden element
  // takes none), so the arrows work; an item is marked only for the keyboard.
  useLayoutEffect(() => {
    if (place) mainRef.current.querySelector('[role="menuitem"]')?.focus();
  }, [place]);

  // The projects beside the first menu, their first row level with the item
  // that opened them, moved up where they would run off the bottom. Where
  // neither side has room (a phone) they lie over the first menu.
  useLayoutEffect(() => {
    if (!picking) return;
    const main = mainRef.current.getBoundingClientRect();
    const item = moveRef.current.getBoundingClientRect();
    const box = sideRef.current.getBoundingClientRect();
    const right = main.right + GAP;
    const left = right + box.width <= window.innerWidth - EDGE ? right
      : main.left - GAP - box.width >= EDGE ? main.left - GAP - box.width
        : Math.max(EDGE, window.innerWidth - EDGE - box.width);
    // 4: the menu's own padding above its first row.
    const top = Math.max(EDGE, Math.min(item.top - 4, window.innerHeight - EDGE - box.height));
    setSidePlace({ top, left });
  }, [picking]);
  useLayoutEffect(() => {
    if (sidePlace && picking === 'keys') sideRef.current.querySelector('[role="menuitem"]')?.focus();
  }, [sidePlace, picking]);

  // Anything else the person turns to closes it: a press outside, the list
  // scrolling under it, the window changing size. A press on its own button
  // is that button's to answer (it closes the menu).
  useEffect(() => {
    const outside = (e) => {
      if (!ref.current?.contains(e.target) && !anchor.contains(e.target)) onClose(false);
    };
    const away = () => onClose(false);
    document.addEventListener('mousedown', outside);
    document.addEventListener('scroll', outside, true);
    window.addEventListener('resize', away);
    return () => {
      document.removeEventListener('mousedown', outside);
      document.removeEventListener('scroll', outside, true);
      window.removeEventListener('resize', away);
    };
  }, [anchor, onClose]);

  const back = () => {
    setPicking(false);
    setSidePlace(null);
    moveRef.current?.focus();
  };
  const closeSide = () => { setPicking(false); setSidePlace(null); };

  const onKeyDown = (e) => {
    const inSide = Boolean(sideRef.current?.contains(document.activeElement));
    if (e.key === 'Escape') {
      e.preventDefault();
      if (picking) back();
      else onClose(true);
      return;
    }
    if (e.key === 'ArrowRight' && document.activeElement === moveRef.current) {
      e.preventDefault();
      setPicking('keys');
      return;
    }
    if (e.key === 'ArrowLeft' && inSide) {
      e.preventDefault();
      back();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const items = [...(inSide ? sideRef.current : mainRef.current).querySelectorAll('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? at + 1 : at - 1;
    items[(next + items.length) % items.length]?.focus();
  };

  const act = (fn) => (e) => { onClose(false); fn(e); };

  return createPortal(
    <div ref={ref} onKeyDown={onKeyDown}>
      <div
        ref={mainRef}
        role="menu"
        data-testid="chat-row-menu"
        // Hidden until it is measured and placed, so it does not flash in a corner.
        style={{ top: place?.top ?? 0, left: place?.left ?? 0, visibility: place ? 'visible' : 'hidden' }}
        className={PANEL}
      >
        {onRename && (
          <button type="button" role="menuitem" onClick={act(onRename)} onMouseEnter={closeSide} className={PLAIN}>
            <Pencil className="w-3.5 h-3.5 shrink-0 text-gray-500" />
            {t('common.rename')}
          </button>
        )}
        {onMove && (
          <button
            ref={moveRef}
            type="button"
            role="menuitem"
            aria-haspopup="menu"
            aria-expanded={Boolean(picking)}
            // A click from the keyboard (Enter, no pointer: detail 0) takes the focus into the projects.
            onClick={(e) => setPicking(e.detail === 0 ? 'keys' : 'pointer')}
            onMouseEnter={() => setPicking((how) => how || 'pointer')}
            className={`${PLAIN} ${picking ? 'bg-gray-100' : ''}`}
          >
            <FolderInput className="w-3.5 h-3.5 shrink-0 text-gray-500" />
            <span className="flex-1 min-w-0 truncate">{t('chat.rowMenu.move')}</span>
            <ChevronRight className="w-3.5 h-3.5 shrink-0 text-gray-400" />
          </button>
        )}
        <button type="button" role="menuitem" onClick={act(onDelete)} onMouseEnter={closeSide}
          className={`${ITEM} text-red-600 hover:bg-red-50`}>
          <Trash2 className="w-3.5 h-3.5 shrink-0" />
          {t('chat.delete')}
        </button>
      </div>
      {picking && (
        <div
          ref={sideRef}
          role="menu"
          aria-label={t('chat.rowMenu.move')}
          data-testid="chat-row-projects"
          style={{ top: sidePlace?.top ?? 0, left: sidePlace?.left ?? 0, visibility: sidePlace ? 'visible' : 'hidden' }}
          className={`${PANEL} max-h-[min(20rem,calc(100vh-1rem))] overflow-y-auto`}
        >
          {[{ id: '', name: t('chat.noProject') }, ...projects].map((p) => {
            const current = (projectId || '') === p.id;
            return (
              <button key={p.id || 'none'} type="button" role="menuitem" aria-current={current || undefined}
                onClick={act(() => onMove(p.id))} className={PLAIN}>
                <span className="flex-1 min-w-0 truncate">{p.name}</span>
                {current && <Check className="w-3.5 h-3.5 shrink-0 text-indigo-600" />}
              </button>
            );
          })}
        </div>
      )}
    </div>,
    document.body,
  );
}
