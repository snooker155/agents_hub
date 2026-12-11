import { useI18n } from '../i18n';
import { useBootHold, useBooting } from '../lib/boot';

/*
 * The one loading indicator: the project mark (public/logo.svg) that unfolds
 * into three orbits, with an optional line of text under it. It mounts as
 * the mark, a core with three satellites on one radius and a spoke to each,
 * holds for a moment, then the spokes fade and every satellite glides to its
 * own orbit while the orbits start turning; every mount replays that
 * entrance. `size` picks the footprint: "lg" for a whole page (the route
 * fallback and a page whose data is not there yet), "md" for a card or a
 * tab, "sm" for a small panel. The geometry, timing and keyframes are in
 * src/loader.css (.ah-loader). Colours come from the theme tokens, so the
 * loader follows the brand palette.
 *
 * It is hidden for its first 0.1s (.ah-wait, src/loader.css), so content
 * that arrives at once is not preceded by a blink of the loader; its room is
 * taken from the start.
 *
 * While the app is starting, the start screen (index.html, src/lib/boot.js)
 * is that one indicator already, over the whole page. A page-sized or
 * card-sized loader mounted meanwhile keeps the start screen up instead of
 * drawing a second one under it: it takes its room and stays empty, and
 * the page shows once its content is in. A small one ("sm": a panel, or
 * work that may run long) is drawn as ever and holds nothing.
 */
// "lg" takes the height of the viewport's content area (flex-1 inside a flex
// column, else a viewport-based minimum), so the animation sits in the middle
// of the page rather than at the top of it.
// One animation everywhere, identical for a page, a card and a panel: the
// ring, the dots and the core never change size, only the space around them
// does (a page fills its area, a card keeps a minimum height, a panel just
// pads).
const RING = 96;
const DOT = 13;
const SIZES = {
  lg: { box: 'flex-1 min-h-[60vh] py-12', ring: RING, dot: DOT, text: 'text-sm' },
  md: { box: 'min-h-[40vh] py-10', ring: RING, dot: DOT, text: 'text-sm' },
  sm: { box: 'py-8', ring: RING, dot: DOT, text: 'text-sm' },
};

export default function PageLoader({ label, size = 'md', className = '', showLabel = true }) {
  const { t } = useI18n();
  const s = SIZES[size] || SIZES.md;
  const text = label === undefined ? t('errorBoundary.loading') : label;
  const standIn = useBooting() && size !== 'sm';
  useBootHold(standIn);
  if (standIn) {
    return <div aria-busy="true" className={`w-full self-stretch ${s.box} ${className}`} />;
  }
  return (
    <div role="status" aria-live="polite" aria-busy="true"
      className={`ah-wait flex flex-col items-center justify-center w-full self-stretch ${s.box} ${className}`}>
      <div className="ah-loader" style={{ width: s.ring, height: s.ring, '--ah-dot': `${s.dot}px` }}>
        <span className="ah-loader__ring" />
        <span className="ah-loader__orbit"><b /><i /></span>
        <span className="ah-loader__orbit ah-loader__orbit--2"><b /><i /></span>
        <span className="ah-loader__orbit ah-loader__orbit--3"><b /><i /></span>
        <span className="ah-loader__core" />
      </div>
      {showLabel && text ? <p className={`mt-4 ${s.text} text-gray-500`}>{text}</p> : null}
    </div>
  );
}
