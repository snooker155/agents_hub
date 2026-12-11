import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { I18nProvider } from '../../i18n';

// A page's tabs on a phone: blocks along the foot of the screen, as many as
// fit in a line; with more tabs than that the last block is "More", which
// opens the rest as a sheet, and the open tab is always among the blocks.

vi.mock('../../lib/phone', async (original) => ({ ...(await original()), usePhone: () => true }));

import { PAGE_TABS, TabStrip } from '../PageTabs';

const NAMES = ['Overview', 'Model', 'Tools', 'Memory', 'Skills', 'Tasks', 'Runs'];
function Tabs({ names = NAMES, open = 'Overview', onPick = () => {}, className = PAGE_TABS }) {
  return (
    <I18nProvider>
      <TabStrip className={className}>
        {names.map((name) => (
          <button key={name} type="button" onClick={() => onPick(name)} aria-current={open === name ? 'page' : undefined}>
            {name}
          </button>
        ))}
      </TabStrip>
    </I18nProvider>
  );
}
const blocks = () => [...document.querySelector(`.${PAGE_TABS}`).children].map((el) => el.textContent);

describe('a page\'s tabs on a phone', () => {
  it('are all blocks when they fit in a line', () => {
    render(<Tabs names={NAMES.slice(0, 5)} />);
    expect(blocks()).toEqual(NAMES.slice(0, 5));
    expect(screen.queryByTestId('page-tabs-more')).toBeNull();
  });

  it('keep the first of them as blocks and put the rest behind "More"', () => {
    const onPick = vi.fn();
    render(<Tabs onPick={onPick} />);
    expect(blocks()).toEqual(['Overview', 'Model', 'Tools', 'Memory', 'More']);
    expect(screen.queryByTestId('page-tabs-sheet')).toBeNull();

    fireEvent.click(screen.getByTestId('page-tabs-more'));
    const sheet = screen.getByTestId('page-tabs-sheet');
    expect(within(sheet).getAllByRole('button').map((el) => el.textContent).filter(Boolean)).toEqual(['Skills', 'Tasks', 'Runs']);

    // Picking one opens it and closes the sheet.
    fireEvent.click(within(sheet).getByText('Tasks'));
    expect(onPick).toHaveBeenCalledWith('Tasks');
    expect(screen.queryByTestId('page-tabs-sheet')).toBeNull();
  });

  it('show the open tab among the blocks even when it is one of the rest', () => {
    render(<Tabs open="Runs" />);
    expect(blocks()).toEqual(['Overview', 'Model', 'Tools', 'Runs', 'More']);
    fireEvent.click(screen.getByTestId('page-tabs-more'));
    const sheet = screen.getByTestId('page-tabs-sheet');
    // The tab that gave up its block heads the sheet.
    expect(within(sheet).getAllByRole('button').map((el) => el.textContent).filter(Boolean)).toEqual(['Memory', 'Skills', 'Tasks']);
  });

  it('leave a card\'s own tabs as a row', () => {
    render(<Tabs className="gap-1" />);
    expect(document.querySelector(`.${PAGE_TABS}`)).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(7);
    expect(screen.queryByTestId('page-tabs-more')).toBeNull();
  });
});
