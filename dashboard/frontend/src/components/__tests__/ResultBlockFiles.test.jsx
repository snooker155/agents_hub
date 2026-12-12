import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

// A result's changed files: a file opens its diff under the list (what the
// run's file tools recorded of it), with the way to the Files tab.

const api = vi.hoisted(() => ({ getTaskFileDiff: null }));
vi.mock('../../api', () => ({ getTaskFileDiff: (...args) => api.getTaskFileDiff(...args) }));

import ResultBlock from '../task/ResultBlock';

const DIFF = '--- a/styles.css\n+++ b/styles.css\n@@ -1,2 +1,2 @@\n body {\n-  color: red;\n+  color: blue;\n';
const entry = {
  agent_id: 'swe_agent', run_id: 'run-12345678', task_id: 'sub', result: 'Styled the page',
  files: ['index.html', 'styles.css'], subtask: { id: 's', key: 'ZS-4', title: 'Style it' },
  changes: [
    { path: 'styles.css', op: 'modify', additions: 1, deletions: 1, binary: false },
    { path: 'old.css', op: 'delete', additions: 0, deletions: 12, binary: false },
  ],
};
const show = (props = {}) => render(
  <MemoryRouter><I18nProvider><ResultBlock entry={entry} taskId="top" {...props} /></I18nProvider></MemoryRouter>,
);

beforeEach(() => {
  api.getTaskFileDiff = vi.fn(() => Promise.resolve({
    data: { changes: [{ run_id: 'run-12345678', agent_id: 'swe_agent', op: 'modify', diff: DIFF, additions: 1, deletions: 1, binary: false }] },
  }));
});

describe('ResultBlock files', () => {
  it('lists the files the run changed, with the lines of those it recorded', () => {
    show();
    const row = screen.getByTestId('result-files');
    expect(row).toHaveTextContent('Changed files:');
    // The files on disk, then the one the run removed.
    expect(within(row).getAllByRole('button').map((b) => b.getAttribute('title')))
      .toEqual(['index.html', 'styles.css', 'old.css']);
    expect(within(row).getByRole('button', { name: /styles\.css/ })).toHaveTextContent('+1 −1');
    expect(within(row).getByText('old.css').className).toContain('line-through');
    expect(screen.queryByTestId('result-file-diff')).toBeNull();
  });

  it('opens a file\'s diff under the list: this run\'s edits of it, read through the page\'s task', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: /styles\.css/ }));
    const panel = screen.getByTestId('result-file-diff');
    expect(api.getTaskFileDiff).toHaveBeenCalledWith('top', 'styles.css', 'run-12345678');
    // The removed and the added line (the words that differ are marked, so
    // a line is several elements).
    expect(await within(panel).findAllByTestId('file-edit')).toHaveLength(1);
    expect(panel).toHaveTextContent('color: red;');
    expect(panel).toHaveTextContent('color: blue;');
    // The same file again closes it.
    fireEvent.click(within(screen.getByTestId('result-files')).getByRole('button', { name: /styles\.css/ }));
    expect(screen.queryByTestId('result-file-diff')).toBeNull();
  });

  it('has a button that opens the file in the Files tab', () => {
    const onOpenFile = vi.fn();
    show({ onOpenFile });
    fireEvent.click(screen.getByRole('button', { name: /styles\.css/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Open in the Files tab' }));
    expect(onOpenFile).toHaveBeenCalledWith('styles.css');
    // A removed file is not in the Files tab: its diff has no such button.
    fireEvent.click(within(screen.getByTestId('result-files')).getByRole('button', { name: /old\.css/ }));
    expect(screen.queryByRole('button', { name: 'Open in the Files tab' })).toBeNull();
  });

  it('says so when no edit of the file was recorded', async () => {
    api.getTaskFileDiff = vi.fn(() => Promise.resolve({ data: { changes: [] } }));
    show({ onOpenFile: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: /index\.html/ }));
    expect(await screen.findByText(/No edit of this file was recorded/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open in the Files tab' })).toBeInTheDocument();
  });

  it('shows no file row for a run that changed nothing', () => {
    show({ entry: { ...entry, files: [], changes: [] } });
    expect(screen.queryByTestId('result-files')).toBeNull();
  });
});
