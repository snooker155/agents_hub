import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

// The Artifacts panel: a list of the changed files and made views on the
// left, the selected one on the right as its diff or its content now.

const getWorkspaceFileContent = vi.fn(() => Promise.resolve({ data: { content: 'print("now")' } }));
vi.mock('../../../api', () => ({ getWorkspaceFileContent: (...a) => getWorkspaceFileContent(...a) }));
vi.mock('../../../views/ViewCard', () => ({ default: ({ viewRef, actions }) => <div data-testid="view-card">{viewRef.title}{actions}</div> }));
vi.mock('../../GraphMirror', () => ({ default: () => null }));
vi.mock('../../ProcessGraph', () => ({ default: () => null, TokenPill: () => null }));
// The file's editor (components/code/FileWorkbench.jsx) stands in: what it was opened with.
vi.mock('../../code/FileWorkbench', () => ({
  default: ({ workspace, path, fileRef }) => (
    <div data-testid="file-workbench" data-file-ref={JSON.stringify(fileRef ?? null)}>{workspace}:{path}</div>
  ),
}));

import { MemoryRouter } from 'react-router-dom';
import { I18nProvider } from '../../../i18n';
import { ArtifactsPanel } from '../panels';
import { artifactFileRef } from '../artifactFile';

const ARTIFACTS = {
  'src/app.py': { op: 'modify', path: 'src/app.py', diff: '@@ -1 +1 @@\n-old\n+new', additions: 1, deletions: 1 },
  'src/new.py': { op: 'add', path: 'src/new.py', diff: '+print("now")', additions: 1, deletions: 0 },
};
const VIEWS = [{ view_id: 'v1', title: 'Sales chart' }];

const draw = (props) => render(<I18nProvider><MemoryRouter><ArtifactsPanel {...props} /></MemoryRouter></I18nProvider>);

describe('ArtifactsPanel', () => {
  it('reads an open file smaller or larger from its header, and keeps the size', () => {
    localStorage.removeItem('agent_hub_artifact_font_scale');
    const { unmount } = draw({ artifacts: ARTIFACTS, views: [], workspace: 'ws', mode: 'diff' });
    const scale = () => screen.getByTestId('artifact-detail').firstElementChild.dataset.fontScale;
    expect(scale()).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: /larger text/i }));
    fireEvent.click(screen.getByRole('button', { name: /larger text/i }));
    expect(scale()).toBe('1.25');
    fireEvent.click(screen.getByRole('button', { name: /smaller text/i }));
    expect(scale()).toBe('1.1');
    unmount();
    draw({ artifacts: ARTIFACTS, views: [], workspace: 'ws', mode: 'diff' });
    expect(scale()).toBe('1.1');
    localStorage.removeItem('agent_hub_artifact_font_scale');
  });

  it('on the main chat shows the list alone below the window width it is given', () => {
    // The panel itself is wide enough (jsdom measures 0 without ResizeObserver);
    // the window is 1440px, below the 2300 the chat asks for.
    const width = window.innerWidth;
    window.innerWidth = 1440;
    try {
      draw({ artifacts: ARTIFACTS, views: VIEWS, workspace: 'ws', sideBySideFrom: 2300 });
      expect(screen.getByTestId('artifacts-box')).toHaveAttribute('data-stacked', 'true');
      expect(screen.queryByTestId('view-card')).not.toBeInTheDocument();
    } finally {
      window.innerWidth = width;
    }
  });

  it('lists files and views and shows the newest view first', () => {
    draw({ artifacts: ARTIFACTS, views: VIEWS, workspace: 'ws' });
    expect(screen.getByText('app.py')).toBeInTheDocument();
    expect(screen.getByText('new.py')).toBeInTheDocument();
    expect(screen.getByTestId('view-card')).toHaveTextContent('Sales chart');
  });

  it('shows the file the page asks for (a file clicked in the chat)', () => {
    draw({ artifacts: ARTIFACTS, views: VIEWS, workspace: 'ws', pick: { key: 'file:src/new.py', nonce: 1 } });
    expect(screen.queryByTestId('view-card')).not.toBeInTheDocument();
    expect(document.querySelector('[data-artifact-path="src/new.py"]').className).toContain('bg-indigo-50');
  });

  it('links a view to its panel under Artifacts', () => {
    draw({ artifacts: {}, views: VIEWS, workspace: 'ws' });
    expect(screen.getByTestId('artifact-open')).toHaveAttribute('href', '/artifacts?folder=__views__&view=v1');
  });

  it('shows each file as it is now by default, deleted files left out', async () => {
    const withDeleted = { ...ARTIFACTS, 'src/old.py': { op: 'delete', path: 'src/old.py', diff: '-gone', additions: 0, deletions: 1 } };
    draw({ artifacts: withDeleted, views: [], workspace: 'ws' });
    expect(screen.queryByText('old.py')).not.toBeInTheDocument();
    // The first file (by path) opens on its content.
    await waitFor(() => expect(getWorkspaceFileContent).toHaveBeenCalledWith('ws', 'src/app.py'));
    await waitFor(() => expect(screen.getByTestId('artifact-detail')).toHaveTextContent('print("now")'));
    expect(screen.getByTestId('artifact-detail').querySelector('.hl-code-block__lang')).toHaveTextContent('python');
    // The code runs to the panel's edges: nothing pads the block.
    const holder = screen.getByTestId('artifact-detail').querySelector('.hl-code-block').parentElement;
    expect(holder.className).not.toMatch(/(^|\s)p[xytblr]?-[1-9]/);
    expect(holder.className).toContain('[&>.hl-code-block]:m-0');
    expect(screen.getByTestId('artifact-detail')).not.toHaveTextContent('-old');
  });

  it('shows what changed in diff mode, deleted files included', () => {
    const withDeleted = { ...ARTIFACTS, 'src/old.py': { op: 'delete', path: 'src/old.py', diff: '-gone', additions: 0, deletions: 1 } };
    draw({ artifacts: withDeleted, views: [], workspace: 'ws', mode: 'diff' });
    expect(screen.getByText('old.py')).toBeInTheDocument();
    expect(screen.getByTestId('artifact-detail')).toHaveTextContent('+new');
    expect(screen.getByTestId('artifact-detail')).toHaveTextContent('-old');
    fireEvent.click(screen.getByText('old.py'));
    expect(screen.getByTestId('artifact-detail')).toHaveTextContent('-gone');
  });

  it('leaves out saved tool outputs in either mode', () => {
    const withSpill = { ...ARTIFACTS,
      'tool-outputs/r1/001-web_fetch.txt': { op: 'add', path: 'tool-outputs/r1/001-web_fetch.txt', diff: '+long', additions: 1, deletions: 0 } };
    const { unmount } = draw({ artifacts: withSpill, views: [], workspace: 'ws' });
    expect(screen.queryByText('001-web_fetch.txt')).not.toBeInTheDocument();
    unmount();
    draw({ artifacts: withSpill, views: [], workspace: 'ws', mode: 'diff' });
    expect(screen.queryByText('001-web_fetch.txt')).not.toBeInTheDocument();
    expect(screen.getByText('app.py')).toBeInTheDocument();
  });

  it('says so when there is nothing yet', () => {
    draw({ artifacts: {}, views: [] });
    expect(screen.getByText(/No files or views yet/)).toBeInTheDocument();
  });

  it('reads a file a chat in a project changed by what its link names, not by the agent\'s own path', async () => {
    // The agent worked in the project's folder: `path` is from there, and the
    // workspace has no file at it. The link is the file's own page.
    const inProject = {
      'app/board.jsx': {
        op: 'modify', path: 'app/board.jsx', diff: '@@ -1 +1 @@\n-a\n+b', additions: 1, deletions: 1,
        url: '/artifacts?file=file_665931a16d144271',
      },
    };
    getWorkspaceFileContent.mockClear();
    draw({ artifacts: inProject, views: [], workspace: 'ws' });
    await waitFor(() => expect(getWorkspaceFileContent).toHaveBeenCalledWith('ws', { fileId: 'file_665931a16d144271' }));
    expect(getWorkspaceFileContent).not.toHaveBeenCalledWith('ws', 'app/board.jsx');
    await waitFor(() => expect(screen.getByTestId('artifact-detail')).toHaveTextContent('print("now")'));
    // Still shown under the name the turn gave it, and edited as the same file.
    expect(screen.getAllByTitle('app/board.jsx').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId('artifact-editor'));
    expect(screen.getByTestId('file-workbench')).toHaveTextContent('ws:app/board.jsx');
    expect(screen.getByTestId('file-workbench').dataset.fileRef).toBe('{"fileId":"file_665931a16d144271"}');
  });

  it('names a changed file for the workspace as its link does', () => {
    expect(artifactFileRef({ path: 'a.py', url: '/artifacts?file=file_1' })).toEqual({ fileId: 'file_1' });
    // A file the registry does not follow: its path from the workspace's folder.
    expect(artifactFileRef({ path: 'a.env', url: '/workspaces/ws?tab=files&file=site%2F.cfg%2Fa.env' })).toBe('site/.cfg/a.env');
    // No link (an older entry, a deleted file): the path as given.
    expect(artifactFileRef({ path: 'src/app.py' })).toBe('src/app.py');
    expect(artifactFileRef({ path: 'src/app.py', url: '/artifacts' })).toBe('src/app.py');
  });

  it('opens a code file in the editor, which alone has Run', () => {
    draw({ artifacts: ARTIFACTS, views: [], workspace: 'ws', pick: { key: 'file:src/new.py', nonce: 1 } });
    fireEvent.click(screen.getByTestId('artifact-editor'));
    expect(screen.getByTestId('file-workbench')).toHaveTextContent('ws:src/new.py');
    expect(screen.queryByTestId('artifact-run')).not.toBeInTheDocument();
    expect(screen.queryByTestId('artifact-detail')).not.toBeInTheDocument();
    // Editor again: back to the file as it is.
    fireEvent.click(screen.getByTestId('artifact-editor'));
    expect(screen.queryByTestId('file-workbench')).not.toBeInTheDocument();
  });

  it('offers no editor on a Markdown file', () => {
    const files = {
      'README.md': { op: 'add', path: 'README.md', diff: '+# r', additions: 1, deletions: 0 },
      'src/a.ts': { op: 'add', path: 'src/a.ts', diff: '+1', additions: 1, deletions: 0 },
    };
    draw({ artifacts: files, views: [], workspace: 'ws', pick: { key: 'file:README.md', nonce: 1 } });
    expect(screen.queryByTestId('artifact-editor')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('a.ts'));
    expect(screen.getByTestId('artifact-editor')).toBeInTheDocument();
  });

  it('offers no editor in diff mode', () => {
    draw({ artifacts: ARTIFACTS, views: [], workspace: 'ws', mode: 'diff' });
    expect(screen.queryByTestId('artifact-editor')).not.toBeInTheDocument();
  });

  it('in a narrow panel shows the list alone, and an item over the whole panel', () => {
    // The panel measures itself: 400px is narrower than list + item side by side.
    const RO = globalThis.ResizeObserver;
    const rect = Element.prototype.getBoundingClientRect;
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    Element.prototype.getBoundingClientRect = function box() { return { width: 400, height: 600 }; };
    try {
      draw({ artifacts: ARTIFACTS, views: VIEWS, workspace: 'ws' });
      expect(screen.getByTestId('artifacts-box')).toHaveAttribute('data-stacked', 'true');
      expect(screen.getByText('app.py')).toBeInTheDocument();
      expect(screen.queryByTestId('view-card')).not.toBeInTheDocument();
      fireEvent.click(screen.getByText('Sales chart'));
      expect(screen.getByTestId('view-card')).toBeInTheDocument();
      expect(screen.queryByText('app.py')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('artifacts-back'));
      expect(screen.getByText('app.py')).toBeInTheDocument();
      expect(screen.queryByTestId('view-card')).not.toBeInTheDocument();
      // Files are blocks with the start of each file: a new one from its
      // diff, a changed one read from the workspace (the mock answers print("now")).
      const cards = screen.getAllByTestId('artifact-card');
      expect(cards).toHaveLength(2);
      expect(cards.find((c) => c.dataset.artifactPath === 'src/new.py')).toHaveTextContent('print("now")');
      expect(cards.find((c) => c.dataset.artifactPath === 'src/app.py')).not.toHaveTextContent('+new');
      // Counts of changed lines belong to the diff mode, not to the files.
      expect(screen.queryByText('+1')).not.toBeInTheDocument();
      // A file carries the way back on its own line, before its name.
      const path = screen.getByText('app.py').closest('[data-artifact-path]').dataset.artifactPath;
      fireEvent.click(screen.getByText('app.py'));
      const back = screen.getByTestId('artifacts-back');
      expect(back.parentElement).toHaveTextContent(path);
      fireEvent.click(back);
      expect(screen.getByText('app.py').closest('[data-artifact-path]')).toBeInTheDocument();
    } finally {
      globalThis.ResizeObserver = RO;
      Element.prototype.getBoundingClientRect = rect;
    }
  });

  it('in a narrow panel shows the file text in Files mode and the diff in Diff mode', async () => {
    const RO = globalThis.ResizeObserver;
    const rect = Element.prototype.getBoundingClientRect;
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    Element.prototype.getBoundingClientRect = function box() { return { width: 400, height: 600 }; };
    const card = () => screen.getAllByTestId('artifact-card').find((c) => c.dataset.artifactPath === 'src/app.py');
    try {
      const { rerender } = draw({ artifacts: ARTIFACTS, views: [], workspace: 'ws', mode: 'content' });
      await waitFor(() => expect(card()).toHaveTextContent('print("now")'));
      expect(card()).not.toHaveTextContent('+1');
      rerender(<I18nProvider><MemoryRouter><ArtifactsPanel artifacts={ARTIFACTS} views={[]} workspace="ws" mode="diff" /></MemoryRouter></I18nProvider>);
      expect(card()).toHaveTextContent('+new');
      expect(card()).toHaveTextContent('-old');
      expect(card()).toHaveTextContent('+1');
    } finally {
      globalThis.ResizeObserver = RO;
      Element.prototype.getBoundingClientRect = rect;
    }
  });

  // The feed (the Chat page's column asks for it): every file one after
  // another, a long one cut to its first lines and opened whole in a modal.
  describe('as a feed', () => {
    const LONG = Array.from({ length: 80 }, (_, i) => `+line ${i + 1}`).join('\n');
    const FILES = {
      ...ARTIFACTS,
      'src/long.py': { op: 'add', path: 'src/long.py', diff: LONG, additions: 80, deletions: 0 },
    };
    const card = (path) => screen.getAllByTestId('artifact-card').find((c) => c.dataset.artifactPath === path);

    it('shows every file and view down one column, with no list beside an open one', async () => {
      draw({ artifacts: FILES, views: VIEWS, workspace: 'ws', layout: 'feed' });
      expect(screen.getByTestId('artifacts-box')).toHaveAttribute('data-layout', 'feed');
      expect(screen.getByTestId('view-card')).toHaveTextContent('Sales chart');
      expect(screen.getAllByTestId('artifact-card')).toHaveLength(3);
      expect(screen.queryByTestId('artifact-detail')).not.toBeInTheDocument();
      // A new file's text is its diff, a changed one is read from the workspace.
      expect(card('src/new.py')).toHaveTextContent('print("now")');
      await waitFor(() => expect(card('src/app.py')).toHaveTextContent('print("now")'));
      expect(card('src/app.py').querySelector('.hl-code-block__lang')).toHaveTextContent('python');
      // A short file is whole and has nothing to unfold.
      expect(card('src/new.py').querySelector('[data-testid="feed-more"]')).toBeNull();
    });

    it('cuts a long file to its first lines and opens it whole in a modal', async () => {
      draw({ artifacts: FILES, views: [], workspace: 'ws', layout: 'feed' });
      const long = card('src/long.py');
      expect(long).toHaveTextContent('line 30');
      expect(long).not.toHaveTextContent('line 31');
      const more = long.querySelector('[data-testid="feed-more"]');
      expect(more).toHaveTextContent('Show all 80 lines');
      expect(screen.queryByTestId('artifact-modal')).not.toBeInTheDocument();
      fireEvent.click(more);
      // The open file, as beside the list: its content and its editor; no
      // "To the list", the window closes by its own X.
      const modal = screen.getByTestId('artifact-modal');
      expect(modal).toHaveAttribute('aria-label', 'src/long.py');
      await waitFor(() => expect(modal.querySelector('[data-testid="artifact-detail"]')).toHaveTextContent('print("now")'));
      expect(modal.querySelector('[data-testid="artifact-editor"]')).not.toBeNull();
      // The feed stays under it.
      expect(screen.getAllByTestId('artifact-card')).toHaveLength(3);
      expect(screen.queryByTestId('artifacts-back')).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId('artifact-modal-close'));
      expect(screen.queryByTestId('artifact-modal')).not.toBeInTheDocument();
    });

    it('opens any file whole from its line, and closes on Escape, the X or a click outside', () => {
      draw({ artifacts: FILES, views: [], workspace: 'ws', layout: 'feed' });
      const open = () => fireEvent.click(card('src/new.py').querySelector('[data-testid="feed-open"]'));
      open();
      expect(screen.getByTestId('artifact-modal')).toHaveAttribute('aria-label', 'src/new.py');
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByTestId('artifact-modal')).not.toBeInTheDocument();
      open();
      fireEvent.click(screen.getByTestId('artifact-modal-close'));
      expect(screen.queryByTestId('artifact-modal')).not.toBeInTheDocument();
      open();
      fireEvent.click(screen.getByTestId('artifact-modal'));
      expect(screen.queryByTestId('artifact-modal')).not.toBeInTheDocument();
    });

    it('shows the start of each diff in Diff mode, deleted files included', () => {
      const withDeleted = { ...FILES, 'src/old.py': { op: 'delete', path: 'src/old.py', diff: '-gone', additions: 0, deletions: 1 } };
      draw({ artifacts: withDeleted, views: [], workspace: 'ws', mode: 'diff', layout: 'feed' });
      expect(card('src/app.py')).toHaveTextContent('+new');
      expect(card('src/app.py')).toHaveTextContent('-old');
      expect(card('src/old.py')).toHaveTextContent('-gone');
      expect(card('src/long.py')).toHaveTextContent('+line 30');
      expect(card('src/long.py')).not.toHaveTextContent('+line 31');
      expect(card('src/long.py')).toHaveTextContent('+80');
    });

    it('scrolls to the file the page asks for and marks it', () => {
      const scrolled = [];
      const scroll = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function into() { scrolled.push(this.dataset.feedKey); };
      try {
        draw({ artifacts: FILES, views: [], workspace: 'ws', layout: 'feed', pick: { key: 'file:src/new.py', nonce: 1 } });
        expect(scrolled).toEqual(['file:src/new.py']);
        expect(card('src/new.py')).toHaveAttribute('data-marked', 'true');
        expect(card('src/app.py')).not.toHaveAttribute('data-marked');
        // Shown in its place in the feed: no modal over it.
        expect(screen.queryByTestId('artifact-modal')).not.toBeInTheDocument();
      } finally {
        Element.prototype.scrollIntoView = scroll;
      }
    });

    it('renders the start of a Markdown file as a document, a cut code fence closed', () => {
      const text = ['# Title', '', '```js', ...Array.from({ length: 60 }, (_, i) => `const a${i} = ${i};`), '```', 'after'];
      const md = { 'README.md': { op: 'add', path: 'README.md', diff: text.map((l) => `+${l}`).join('\n'), additions: text.length, deletions: 0 } };
      draw({ artifacts: md, views: [], workspace: 'ws', layout: 'feed' });
      const readme = card('README.md');
      expect(readme.querySelector('h1')).toHaveTextContent('Title');
      expect(readme).toHaveTextContent('const a0 = 0;');
      expect(readme).not.toHaveTextContent('after');
      expect(readme.querySelector('[data-testid="feed-more"]')).toHaveTextContent(`Show all ${text.length} lines`);
    });
  });
});
