// The look of one tab in a row of tabs (TabStrip, PageTabs.jsx). Kept apart
// from the components, which a file with fast refresh may alone export.

const TAB_TONES = {
  indigo: 'bg-indigo-100 text-indigo-700',
  cyan: 'bg-cyan-100 text-cyan-700',
};

/** The classes of one tab in a row (TabStrip): the open one is marked by its
    background, as the open row of the menu is, the others are plain text
    until the pointer is over them. One look for every page's tabs, so a
    page passes only whether the tab is open. */
export function tabClass(active, tone = 'indigo') {
  return `inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 py-1.5 text-sm font-medium transition-colors ${
    active ? TAB_TONES[tone] || TAB_TONES.indigo : 'text-gray-500 hover:bg-gray-100 hover:text-gray-700'}`;
}
