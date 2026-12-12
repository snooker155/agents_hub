import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../../i18n';

vi.mock('../files/TaskFilesCard', () => ({ default: () => null }));
const api = vi.hoisted(() => ({ getTaskFileDiff: null }));
vi.mock('../../api', () => ({
  getTaskFileDiff: (...args) => api.getTaskFileDiff(...args),
  getTaskFileRawUrl: () => '',
}));

import { TaskFilesTab } from '../task/TaskFilesTab';
import { buildFileTree } from '../task/taskUtils';

const files = ['index.html', 'styles.css'];
const show = (props) => render(
  <MemoryRouter><I18nProvider>
    <TaskFilesTab
      task={{ id: 't' }} id="t" workspaceFiles={files} fileTree={buildFileTree(files)}
      expandedFolders={new Set()} setExpandedFolders={vi.fn()} toggleFolder={vi.fn()}
      loadFileContent={vi.fn()} mdViewMode="rendered" pdfViewMode="render"
      setMdViewMode={vi.fn()} setPdfViewMode={vi.fn()} fileContentError=""
      selectedFileIsPdf={false} selectedFileSize={10} {...props}
    />
  </I18nProvider></MemoryRouter>,
);

describe('TaskFilesTab switching files', () => {
  it('keeps the last file in view, dimmed, while the next one loads', () => {
    show({ selectedFilePath: 'styles.css', selectedFileContent: '<html>menu</html>', fileContentLoading: true });
    const preview = screen.getByTestId('file-preview');
    expect(preview).toHaveTextContent('<html>menu</html>');
    expect(preview.className).toMatch(/opacity-50/);
    expect(screen.queryByRole('status')).toBeNull();   // no loader swapped in
  });

  it('shows the loader only before any file is in', () => {
    show({ selectedFilePath: 'index.html', selectedFileContent: '', fileContentLoading: true });
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  // A code file is shown as the project's Files tab shows it: a code block
  // named by its language, not bare text; other text stays as it is.
  it('shows a code file in a highlighted code block', () => {
    const { unmount } = show({ selectedFilePath: 'styles.css', selectedFileContent: 'a { color: red; }', fileContentLoading: false });
    const block = screen.getByTestId('code-block');
    expect(block).toHaveTextContent('css');
    expect(block).toHaveTextContent('a { color: red; }');
    unmount();
    show({ workspaceFiles: ['notes.txt'], fileTree: buildFileTree(['notes.txt']),
      selectedFilePath: 'notes.txt', selectedFileContent: 'plain words', fileContentLoading: false });
    expect(screen.queryByTestId('code-block')).toBeNull();
    expect(screen.getByTestId('file-preview')).toHaveTextContent('plain words');
  });

  // The open file as the edits the task's runs made to it.
  it('shows the open file as its recorded edits, every run\'s, each under whose it is', async () => {
    const diff = (from, to) => `--- a/styles.css\n+++ b/styles.css\n@@ -1 +1 @@\n-a { color: ${from}; }\n+a { color: ${to}; }\n`;
    api.getTaskFileDiff = vi.fn(() => Promise.resolve({ data: { changes: [
      { run_id: 'run-aaaaaaaa1', agent_id: 'swe_agent', at: '2026-12-12T00:38:45Z', op: 'modify', diff: diff('red', 'teal'), additions: 1, deletions: 1, binary: false },
      { run_id: 'run-bbbbbbbb2', agent_id: 'code_reviewer', at: '2026-12-12T01:54:21Z', op: 'modify', diff: diff('teal', 'navy'), additions: 1, deletions: 1, binary: false,
        subtask: { id: 's', key: 'ZS-4', title: 'Style it' } },
    ] } }));
    show({ selectedFilePath: 'styles.css', selectedFileContent: 'a { color: navy; }', fileContentLoading: false });
    const views = screen.getByTestId('file-view-switch');
    expect(within(views).getByRole('button', { name: 'File' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByTestId('file-edits')).toBeNull();

    fireEvent.click(within(views).getByRole('button', { name: 'Diff' }));
    // Every run's edits of the file: no run is named in the request.
    expect(api.getTaskFileDiff).toHaveBeenCalledWith('t', 'styles.css', null);
    expect(screen.queryByTestId('file-preview')).toBeNull();
    const edits = await screen.findAllByTestId('file-edit');
    expect(edits).toHaveLength(2);
    expect(edits[0]).toHaveTextContent('swe_agent');
    expect(within(edits[0]).getByRole('link', { name: 'run-aaaa' })).toHaveAttribute('href', '/messages/run-aaaaaaaa1');
    expect(edits[1]).toHaveTextContent('code_reviewer');
    expect(edits[1]).toHaveTextContent('ZS-4 · Style it');
    expect(edits[1]).toHaveTextContent('color: navy;');

    fireEvent.click(within(views).getByRole('button', { name: 'File' }));
    expect(screen.getByTestId('file-preview')).toHaveTextContent('a { color: navy; }');
  });

  it('says so for a file with no recorded edit', async () => {
    api.getTaskFileDiff = vi.fn(() => Promise.resolve({ data: { changes: [] } }));
    show({ selectedFilePath: 'index.html', selectedFileContent: '<html></html>', fileContentLoading: false });
    fireEvent.click(within(screen.getByTestId('file-view-switch')).getByRole('button', { name: 'Diff' }));
    expect(await screen.findByText(/No edit of this file was recorded/)).toBeInTheDocument();
  });
});
