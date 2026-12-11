/**
 * The code of a conversation, in its Artifacts panel (panels.jsx): every
 * `kind: "code"` view produced in it, grouped by filename (an agent revising
 * a snippet may answer with a new view of the same filename rather than a new
 * version of the same one, so grouping happens on the frontend, across view
 * ids), and the code blocks of its replies not yet saved as views; the
 * selected one at work in a CodeWorkbench (components/code): editor,
 * versions, run and save actions.
 *
 * Its parts: useChatCode.js (the list, from the page: useConversationCode.js),
 * CodeSection (its rows in the panel's list), CodeFeed (each snippet with its
 * start, in the panel's feed) and CodeDetail (the workbench).
 */
import { useEffect, useMemo, useState } from 'react';
import FitText from '../FitText';
import { Code2, Loader2 } from 'lucide-react';
import { useI18n } from '../../i18n';
import { useChatPage } from './context';
import { createCodeFromReply, getSnippetVersions } from '../../api/code';
import { replyBlockLabel } from './replyCode';
import CodeWorkbench from '../code/CodeWorkbench';
import CodeBlock from '../CodeBlock';
import { SOURCE_EDGE } from '../../lib/phone';
import ArtifactFeedBlock from './ArtifactFeedBlock';
import { feedHead } from './artifactFeed';

function SnippetListItem({ group, selected, onSelect }) {
  const { latest } = group;
  return (
    <button
      type="button"
      onClick={() => onSelect(latest.view_id)}
      className={`w-full text-left px-3 py-2 border-b border-gray-100 dark:border-gray-800 border-l-2 ${
        selected
          ? 'bg-indigo-50 dark:bg-indigo-950 border-l-indigo-500'
          : 'border-l-transparent hover:bg-gray-50 dark:hover:bg-gray-800'
      }`}
    >
      <div className="text-xs font-medium text-gray-800 dark:text-gray-100 truncate">{group.filename}</div>
      <div className="text-[10px] text-gray-500 dark:text-gray-400 flex items-center gap-1">
        {latest.language && <span className="uppercase">{latest.language}</span>}
        {latest.version != null && <span>v{latest.version}</span>}
        {group.items.length > 1 && <span>· {group.items.length}</span>}
      </div>
    </button>
  );
}

/** A fenced block of a reply, listed with the saved ones, marked unsaved, until it is saved. */
function ReplyListItem({ block, selected, onSelect, t }) {
  return (
    <button
      type="button"
      onClick={() => onSelect(block.id)}
      data-testid="reply-snippet"
      className={`w-full text-left px-3 py-2 border-b border-gray-100 dark:border-gray-800 border-l-2 ${
        selected
          ? 'bg-indigo-50 dark:bg-indigo-950 border-l-indigo-500'
          : 'border-l-transparent hover:bg-gray-50 dark:hover:bg-gray-800'
      }`}
    >
      <div className="text-xs font-medium text-gray-800 dark:text-gray-100 truncate">{replyBlockLabel(block, t('chat.codeBlock.plain'))}</div>
      <div className="text-[10px] text-gray-500 dark:text-gray-400 flex items-center gap-1">
        {block.language && <span className="uppercase">{block.language}</span>}
        <span>· {t('chat.code.replyUnsaved')}</span>
      </div>
    </button>
  );
}

const isReplyId = (id) => typeof id === 'string' && id.startsWith('reply:');

const PREVIEW_LINES = 5;

/** A snippet in the narrow panel's list: a block across the whole list with its name, language,
 * version and its first lines (an ellipsis when there is more), like a file
 * card (panels.jsx). */
function CodeCard({ title, language, version, count, unsaved, body, onClick, testId, t }) {
  const lines = (body || '').replace(/\s+$/, '').split('\n');
  const more = lines.length > PREVIEW_LINES;
  return (
    <button type="button" onClick={onClick} data-testid={testId} title={title}
      className="group block w-full text-left rounded-lg border border-gray-300 bg-white overflow-hidden shadow-sm transition-colors hover:border-indigo-300 hover:bg-indigo-50/40">
      <span className="flex items-center gap-2 px-3 py-2 border-b border-gray-300 transition-colors bg-gray-200 group-hover:border-indigo-200 group-hover:bg-indigo-100">
        <Code2 className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
        <FitText sizes={[14, 13, 12, 11]} className="min-w-0 font-semibold text-gray-900 transition-colors group-hover:text-indigo-700">{title}</FitText>
        {/* One type for every mark: language, version, how many, where from;
            the same as a file block's folder (panels.jsx). */}
        <span className="ml-auto flex items-center gap-1 shrink-0 text-xs text-gray-500">
          {language && <span>{language}</span>}
          {version != null && <span>v{version}</span>}
          {count > 1 && <span>· {count}</span>}
          {unsaved && <span>· {t('chat.code.replyUnsaved')}</span>}
        </span>
      </span>
      {body ? (
        <span className="block py-2 font-mono text-[12px] leading-5 text-gray-700" data-testid="code-card-preview">
          {lines.slice(0, PREVIEW_LINES).map((line, i) => (
            <span key={i} className="block px-3 whitespace-pre overflow-hidden text-ellipsis">{line || ' '}</span>
          ))}
          {more && <span className="block px-3 leading-4 text-gray-400" data-testid="preview-more">…</span>}
        </span>
      ) : (
        <span className="flex items-center gap-2 px-3 py-2 text-xs text-gray-400">
          <Loader2 className="w-3.5 h-3.5 animate-spin" />
        </span>
      )}
    </button>
  );
}

/** The code's rows in the Artifacts panel's list; `selectedId` is a view or reply id.
 * `cards`: the narrow panel, where the list has the panel to itself and each
 * snippet is a card with its first lines. */
export function CodeSection({ code, selectedId, onSelect, className = '', cards = false }) {
  const { t } = useI18n();
  if (!code || (!code.count && !code.listLoading && !code.listError)) return null;
  return (
    <section className={className} data-testid="artifacts-code">
      <div className="flex items-center gap-1.5 px-3 pb-1 text-xs font-semibold text-gray-600">
        <Code2 className="w-3.5 h-3.5 text-indigo-500" />
        {t('chat.code.sectionCount', { count: code.count })}
      </div>
      {code.listLoading && !code.count ? (
        <div className="ah-wait flex items-center gap-2 text-xs text-gray-500 px-3 py-1.5">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> {t('chat.code.loadingList')}
        </div>
      ) : code.listError ? (
        <div className="px-3 py-1.5 text-xs text-red-600">{code.listError}</div>
      ) : null}
      {cards ? (
        <div className="mt-1 px-3 space-y-2">
          {code.groups.map((group) => (
            <CodeCard
              key={group.filename}
              testId="code-card"
              title={group.filename}
              language={group.latest.language}
              version={group.latest.version}
              count={group.items.length}
              body={code.envelopes?.[group.latest.view_id]?.spec?.body}
              onClick={() => onSelect(group.latest.view_id)}
              t={t}
            />
          ))}
          {code.replies.map((block) => (
            <CodeCard
              key={block.id}
              testId="reply-snippet"
              title={replyBlockLabel(block, t('chat.codeBlock.plain'))}
              language={block.language}
              unsaved
              body={block.body}
              onClick={() => onSelect(block.id)}
              t={t}
            />
          ))}
        </div>
      ) : code.groups.map((group) => (
        <SnippetListItem
          key={group.filename}
          group={group}
          selected={group.items.some((it) => it.view_id === selectedId)}
          onSelect={onSelect}
        />
      ))}
      {/* A reply's unsaved block follows the saved ones in the same list,
          marked as unsaved on its own row; no heading of its own. */}
      {!cards && code.replies.map((block) => (
        <ReplyListItem key={block.id} block={block} selected={block.id === selectedId} onSelect={onSelect} t={t} />
      ))}
    </section>
  );
}

/** A snippet in the feed: its name over its first lines, highlighted. */
function FeedCode({ id, title, language, version, count, unsaved, body, marked, onOpen, testId, t }) {
  const { head, total, more } = feedHead(body);
  return (
    <ArtifactFeedBlock
      feedKey={`code:${id}`} testId={testId} marked={marked} title={title} t={t}
      icon={<Code2 className="w-3.5 h-3.5 text-indigo-500 shrink-0" />}
      marks={(
        <>
          {version != null && <span>v{version}</span>}
          {count > 1 && <span>· {count}</span>}
          {unsaved && <span>· {t('chat.code.replyUnsaved')}</span>}
        </>
      )}
      onOpen={() => onOpen(id)} more={more} total={total}
    >
      {body == null ? (
        <div className="flex items-center px-3 py-2 text-gray-400"><Loader2 className="w-3.5 h-3.5 animate-spin" /></div>
      ) : (
        <div className={SOURCE_EDGE} data-quote-source={title} data-quote-lines data-testid="feed-body">
          <CodeBlock language={language} code={head} copyText={body} />
        </div>
      )}
    </ArtifactFeedBlock>
  );
}

/** The code in the Artifacts panel's feed: every snippet one after another,
 * a long one cut to its start; `onOpen(id)` opens one in its workbench.
 * `markedId`: the view or reply id the page asked to show. */
export function CodeFeed({ code, markedId = null, onOpen, className = '' }) {
  const { t } = useI18n();
  if (!code || (!code.count && !code.listLoading && !code.listError)) return null;
  return (
    <section className={className} data-testid="artifacts-code">
      <div className="flex items-center gap-1.5 pb-1.5 text-xs font-semibold text-gray-600">
        <Code2 className="w-3.5 h-3.5 text-indigo-500" />
        {t('chat.code.sectionCount', { count: code.count })}
      </div>
      {code.listLoading && !code.count ? (
        <div className="ah-wait flex items-center gap-2 text-xs text-gray-500 py-1.5">
          <Loader2 className="w-3.5 h-3.5 animate-spin" /> {t('chat.code.loadingList')}
        </div>
      ) : code.listError ? (
        <div className="py-1.5 text-xs text-red-600">{code.listError}</div>
      ) : null}
      <div className="space-y-3">
        {(code.groups || []).map((group) => (
          <FeedCode
            key={group.filename}
            testId="code-card"
            id={group.latest.view_id}
            title={group.filename}
            language={group.latest.language}
            version={group.latest.version}
            count={group.items.length}
            body={code.envelopes?.[group.latest.view_id]?.spec?.body}
            marked={group.items.some((it) => it.view_id === markedId)}
            onOpen={onOpen}
            t={t}
          />
        ))}
        {(code.replies || []).map((block) => (
          <FeedCode
            key={block.id}
            testId="reply-snippet"
            id={block.id}
            title={replyBlockLabel(block, t('chat.codeBlock.plain'))}
            language={block.language}
            unsaved
            body={block.body ?? ''}
            marked={block.id === markedId}
            onOpen={onOpen}
            t={t}
          />
        ))}
      </div>
    </section>
  );
}

/** The selected snippet at work: a saved view, or a reply's block. */
export function CodeDetail({ code, viewId, onBack = null }) {
  const {
    currentConv, currentConvId, markReplySaved = () => {}, projects, selectedWorkspace,
    setCodeFocus = () => {}, setInput, t, textareaRef,
  } = useChatPage();
  const { envelopes, setEnvelopes, replies } = code;

  const isReply = isReplyId(viewId);
  const selectedReply = isReply ? replies.find((b) => b.id === viewId) || null : null;
  const replyWorkspace = currentConv?.workspace || selectedWorkspace;
  // A block's own version history, kept by the backend under a key of this
  // conversation and block, without a view (api/code.js getSnippetVersions).
  // Loaded when the block is selected: its latest version is what the editor
  // opens with, and Versions and diff read the same history.
  const replyKey = selectedReply ? `${currentConvId || 'conv'}:${selectedReply.id}` : null;
  const [replyVersions, setReplyVersions] = useState({ key: null, versions: [] });
  useEffect(() => {
    if (!replyKey) return undefined;
    let cancelled = false;
    getSnippetVersions(replyKey, replyWorkspace)
      .then((res) => { if (!cancelled) setReplyVersions({ key: replyKey, versions: res.data?.versions || [] }); })
      .catch(() => { if (!cancelled) setReplyVersions({ key: replyKey, versions: [] }); });
    return () => { cancelled = true; };
  }, [replyKey, replyWorkspace]);
  const replyLatest = replyVersions.key === replyKey && replyVersions.versions.length
    ? replyVersions.versions[replyVersions.versions.length - 1] : null;

  // A reply's block is shown through the same shape a view has, so the
  // workbench needs no second path. Kept by identity: the workbench resets on
  // a new envelope object, so a saved version (a new latest) is what the
  // editor shows next. `base` is the reply's own text, version 1 of a history.
  const replyEnvelope = useMemo(() => (selectedReply ? {
    view_id: selectedReply.id, kind: 'code', reply: true,
    spec: {
      filename: selectedReply.name || selectedReply.filename, language: selectedReply.language,
      body: replyLatest ? replyLatest.body : selectedReply.body,
      version: replyLatest ? replyLatest.version : undefined,
      base: selectedReply.body,
    },
  } : null), [selectedReply, replyLatest]);
  const selectedEnvelope = isReply ? replyEnvelope : (viewId ? envelopes[viewId] : null);

  // "Save as view", and only on request: the block (as edited in the
  // workbench) becomes a code view owned by the reply's run, joins the list
  // and stays selected; the reply's copy leaves the list. Nothing else
  // makes a view: a block is run, versioned and saved to a project as it is.
  const [savingView, setSavingView] = useState(false);
  const [saveViewError, setSaveViewError] = useState('');
  const [draftForView, setDraftForView] = useState(null);
  const handleSaveAsView = async () => {
    if (!selectedReply) return;
    setSavingView(true);
    setSaveViewError('');
    try {
      const { data } = await createCodeFromReply({
        body: draftForView ?? replyEnvelope.spec.body, language: selectedReply.language,
        filename: selectedReply.name || selectedReply.filename,
        runId: selectedReply.run_id, workspace: replyWorkspace,
      });
      markReplySaved(selectedReply.id);
      setCodeFocus({ view: data, nonce: Date.now() });
    } catch (e) {
      setSaveViewError(e?.response?.data?.detail || t('chat.code.saveFailed'));
    } finally {
      setSavingView(false);
    }
  };
  const saveAsView = useMemo(() => (isReply ? { onClick: handleSaveAsView, busy: savingView, error: saveViewError } : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [isReply, savingView, saveViewError, selectedReply, replyEnvelope, draftForView]);

  const onVersionSaved = (data) => {
    if (isReply) setReplyVersions({ key: replyKey, versions: Array.isArray(data) ? data : [] });
    else if (data?.view_id) setEnvelopes((prev) => ({ ...prev, [data.view_id]: data }));
  };

  const chat = useMemo(() => ({
    setInput: (text) => { setInput(text); textareaRef?.current?.focus(); },
  }), [setInput, textareaRef]);

  if (!selectedEnvelope) {
    return (
      <div className="flex-1 flex items-center justify-center text-xs text-gray-500 dark:text-gray-400 p-6 text-center leading-relaxed">
        <Loader2 className="w-4 h-4 animate-spin" />
      </div>
    );
  }
  return (
    <div
      className="flex-1 min-w-0 flex flex-col"
      data-testid="artifact-code-detail"
      data-quote-source={selectedEnvelope.spec?.filename || selectedEnvelope.title || t('chat.quote.fallbackSource')}
    >
      <CodeWorkbench
        envelope={selectedEnvelope}
        isReply={isReply}
        replyKey={replyKey}
        workspace={isReply ? replyWorkspace : selectedEnvelope.workspace}
        projects={projects}
        onVersionSaved={onVersionSaved}
        onDraftChange={isReply ? setDraftForView : undefined}
        saveAsView={saveAsView}
        chat={chat}
        className="flex-1 min-h-0"
        onBack={onBack}
      />
    </div>
  );
}
