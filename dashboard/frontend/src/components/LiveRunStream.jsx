import { useCallback, useEffect, useRef, useState } from 'react';
import { Radio, ChevronDown, ChevronRight, Brain, Wrench, AlertCircle, Globe, MessageSquarePlus, Send } from 'lucide-react';
import { useChannel } from './stream';
import { autoGrowTextarea } from '../lib/autoGrow';
import { useI18n } from '../i18n';
import { getRunBrowserSession, setBrowserControl } from '../api/browser';
import { listRunSteering, steerRun } from '../api/steering';
import { flattenModelCatalog, getModelsCatalog } from '../api/agentLoop';
import { BrowserToolbar, BrowserViewport, useBrowserSession } from './browser';
import { steerCaption } from './chat/steering';
import ToolStatusMark from './ToolStatusMark';
import { toolOutcome, toolStatus } from './toolStatus';

/*
 * Live view of agent runs happening on one session channel.
 *
 * Chat gets its live text from the `/api/chat/stream` response body, which only
 * exists for a request the browser itself made. Everything else — a task worker,
 * a flow node, a node-managed run — executes in another process, so its output
 * reaches the browser over the session's SSE channel instead (published by
 * `agents.callbacks.SessionPublishCallback`). This component renders that
 * channel: one block per run, with the answer text as it streams, the model's
 * thinking, and the tool calls in between.
 *
 * Token events only arrive when agent streaming is enabled in Settings; with it
 * off the same block still fills in with tool calls, thinking and the final
 * answer, just in steps rather than continuously.
 *
 * A run that uses the browser tools gets a Browser panel under its tools: the
 * page its session is on, live, with a Take control toggle (docs/browser.md).
 * `browserSession` asks for that lookup before any browser tool shows up, for
 * a page that already knows the run was handed a session.
 *
 * A running run also gets a small box to talk to it (docs/steering.md):
 * "Steer" puts the message in front of the model before its next step,
 * "Interrupt" stops the run and, for a task, starts it again with the
 * message in its instruction. What was sent shows under the box with where
 * each message is.
 */

// Keep a bounded amount of streamed text per run: a long agent run can emit
// hundreds of KB, and this view is a live tail, not the archive (the run log
// and the Runs tab hold the full record).
const MAX_TEXT = 40000;

const clip = (text) => (text.length > MAX_TEXT ? text.slice(text.length - MAX_TEXT) : text);

// Streamed text joins the text entry it follows; after a thought or a tool
// call it starts a new one, so the timeline keeps the order things happened in.
function appendText(timeline, token) {
  if (!token) return timeline;
  const last = timeline[timeline.length - 1];
  if (last?.kind === 'text') {
    return [...timeline.slice(0, -1), { kind: 'text', content: clip(last.content + token) }];
  }
  return [...timeline, { kind: 'text', content: token }];
}

/**
 * One run's live state, rebuilt from the catch-up snapshot the server keeps
 * (`common.live_runs`). A page that opens while a run is half-way through
 * starts from this rather than from the middle of the broadcast.
 */
function seedRuns(seed) {
  if (!seed || !seed.run_id) return [];
  return [{
    run_id: String(seed.run_id),
    agent_id: seed.agent_id || '',
    text: clip(String(seed.text || '')),
    thinking: (seed.thinking || []).map((entry) => String(entry?.content ?? entry ?? '')),
    tools: (seed.tools || []).map((tool) => ({ ...tool })),
    // A snapshot keeps no order between thinking and tools, so the timeline
    // it seeds lists the thinking first; what streams after it is in order.
    timeline: [
      ...(seed.thinking || []).map((entry) => ({ kind: 'thinking', content: String(entry?.content ?? entry ?? '') })),
      ...(seed.tools || []).map((_, i) => ({ kind: 'tool', index: i })),
      ...(seed.text ? [{ kind: 'text', content: clip(String(seed.text)) }] : []),
    ],
    errors: seed.error ? [String(seed.error)] : [],
    done: seed.status !== 'running',
    ok: seed.status === 'finished',
    usage: seed.usage || null,
    duration_ms: seed.duration_ms ?? null,
    started_at: seed.started_at ? seed.started_at * 1000 : Date.now(),
  }];
}

/**
 * Subscribe to `sessionId` and accumulate its runs.
 * Returns `{ runs, activeCount }`; `runs` is oldest-first.
 *
 * The runs are stored together with the session they belong to, so switching
 * sessions drops the previous one's blocks without an effect that resets state
 * (which would render the stale list for a frame before clearing it).
 *
 * `runId` narrows the panel to one run, for a page that is about that run and
 * not about everything its session happens to be doing. `seed` is where the
 * accumulation starts, so what streamed before the page opened is not lost; the
 * caller is expected to have it in hand before mounting, since events arriving
 * before a seed could not be told apart from the text already in it.
 */
function useLiveRunStream(sessionId, { runId = null, seed = null } = {}) {
  const key = `${sessionId || ''}|${runId || ''}`;
  const [state, setState] = useState(() => ({ sessionId: key, runs: seedRuns(seed) }));
  const runs = state.sessionId === key ? state.runs : seedRuns(seed);

  const upsert = useCallback((runId, mutate) => {
    if (!runId) return;
    setState((prev) => {
      const list = prev.sessionId === key ? prev.runs : [];
      const idx = list.findIndex((r) => r.run_id === runId);
      if (idx === -1) {
        return { sessionId: key, runs: [...list, mutate({
          run_id: runId, agent_id: '', text: '', thinking: [], tools: [], timeline: [],
          errors: [], done: false, ok: null, usage: null, duration_ms: null,
          started_at: Date.now(),
        })] };
      }
      const next = [...list];
      next[idx] = mutate(next[idx]);
      return { sessionId: key, runs: next };
    });
  }, [key]);

  useChannel(sessionId || null, useCallback((ev) => {
    if (!ev || !ev.type || ev.type === 'heartbeat') return;
    const eventRunId = ev.run_id;
    // A session channel carries every run on that session; a panel about one
    // run wants only its own.
    if (runId && String(eventRunId || '') !== String(runId)) return;

    switch (ev.type) {
      case 'meta':
        upsert(eventRunId, (r) => ({ ...r, agent_id: ev.agent_id || r.agent_id }));
        break;
      case 'token':
        upsert(eventRunId, (r) => ({ ...r, text: clip(r.text + (ev.token || '')), timeline: appendText(r.timeline, ev.token || '') }));
        break;
      case 'thinking': {
        const content = String(ev.message || ev.content || '');
        upsert(eventRunId, (r) => ({
          ...r, thinking: [...r.thinking, content], timeline: [...r.timeline, { kind: 'thinking', content }],
        }));
        break;
      }
      case 'tool_start':
        upsert(eventRunId, (r) => ({
          ...r,
          tools: [...r.tools, { step: ev.step, tool: ev.tool, input: ev.input || '', output: null, error: null, running: true }],
          timeline: [...r.timeline, { kind: 'tool', index: r.tools.length }],
        }));
        break;
      case 'tool_end':
        upsert(eventRunId, (r) => {
          if (!r.tools.length) return r;
          const tools = [...r.tools];
          tools[tools.length - 1] = { ...tools[tools.length - 1], output: ev.output || '', running: false, ...toolOutcome(ev) };
          return { ...r, tools };
        });
        break;
      case 'tool_error':
        upsert(eventRunId, (r) => {
          if (!r.tools.length) return { ...r, errors: [...r.errors, String(ev.error || '')] };
          const tools = [...r.tools];
          tools[tools.length - 1] = { ...tools[tools.length - 1], error: String(ev.error || ''), running: false, status: 'error', ...toolOutcome(ev) };
          return { ...r, tools };
        });
        break;
      case 'error':
        upsert(eventRunId, (r) => ({ ...r, errors: [...r.errors, String(ev.error || '')] }));
        break;
      case 'done':
        upsert(eventRunId, (r) => ({
          ...r,
          // The streamed text is what the user watched appear; fall back to the
          // final response only when nothing streamed (streaming off, or a run
          // that answered in one shot).
          text: clip(r.text.trim() ? r.text : String(ev.response || '')),
          done: true,
          ok: !!ev.ok,
          usage: ev.usage || null,
          duration_ms: ev.duration_ms ?? null,
        }));
        break;
      default:
        break;
    }
  }, [upsert, runId]));

  return { runs, activeCount: runs.filter((r) => !r.done).length };
}

function ToolRow({ tool }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const hasDetail = !!(tool.input || tool.output || tool.error);
  const status = toolStatus(tool);
  return (
    <div className="text-xs">
      <button
        type="button"
        onClick={() => hasDetail && setOpen((o) => !o)}
        className={`flex items-center gap-1.5 text-left w-full ${hasDetail ? 'cursor-pointer' : 'cursor-default'}`}
      >
        {hasDetail
          ? (open ? <ChevronDown className="w-3 h-3 text-gray-400" /> : <ChevronRight className="w-3 h-3 text-gray-400" />)
          : <span className="w-3" />}
        <ToolStatusMark entry={tool} />
        <Wrench className={`w-3 h-3 ${status === 'error' ? 'text-red-500' : 'text-indigo-500'}`} />
        <span className="font-mono text-gray-700">{tool.tool}</span>
        {status === 'running' && (
          <span className="text-[10px] text-indigo-500 animate-pulse">{t('liveRunStream.running')}</span>
        )}
      </button>
      {open && (
        <div className="ml-6 mt-1 space-y-1">
          {tool.input && <pre className="whitespace-pre-wrap break-words text-[11px] text-gray-500 bg-gray-50 rounded px-2 py-1">{tool.input}</pre>}
          {tool.output && <pre className="whitespace-pre-wrap break-words text-[11px] text-gray-600 bg-gray-50 rounded px-2 py-1">{tool.output}</pre>}
          {tool.error && <pre className="whitespace-pre-wrap break-words text-[11px] text-red-600 bg-red-50 rounded px-2 py-1">{tool.error}</pre>}
        </div>
      )}
    </div>
  );
}

const isBrowserTool = (name) => typeof name === 'string' && name.startsWith('browser_');

/**
 * The browser session a run is using, looked up once the run has used a
 * browser tool (or at once, when the page already knows there is one). A 404
 * is asked again on the next browser_* call, since a run's first
 * browser_open is what creates its session.
 */
function useRunBrowserSession(runId, browserCalls, forced) {
  const [found, setFound] = useState(null);
  const asked = useRef(-1);
  const mounted = useRef(true);
  const wanted = forced || browserCalls > 0;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!runId || !wanted || found || asked.current === browserCalls) return;
    asked.current = browserCalls;
    getRunBrowserSession(runId)
      .then(({ data }) => { if (mounted.current && data?.session_id) setFound(data); })
      .catch(() => {});
  }, [runId, wanted, found, browserCalls]);
  return found;
}

/**
 * The page a run's browser is on, under its tools. Polls while the run is
 * going and the panel is open; a finished run shows the frame it left once.
 * "Take control" turns the picture into an input surface on the same session
 * the agent's browser_act works in, so a person can get past a login or a
 * consent banner and hand the page back.
 */
function RunBrowserPanel({ session, done }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  const [controlling, setControlling] = useState(false);
  const live = open && !done;
  const { frame, loading, send, navigate, inputError, error, status } =
    useBrowserSession(open ? session.session_id : null, { active: live });
  const gone = status === 404;
  // Taking control is told to the service, so the agent's next browser step
  // waits instead of fighting the person for the page; releasing, or leaving
  // the page, hands it back (a hold also lapses on its own when nobody
  // watches).
  const toggleControl = () => {
    const next = !controlling;
    setControlling(next);
    setBrowserControl(session.session_id, next).catch(() => {});
  };
  useEffect(() => () => {
    if (controlling) setBrowserControl(session.session_id, false).catch(() => {});
  }, [controlling, session.session_id]);
  return (
    <div className="rounded-md border border-gray-200 bg-white" data-testid="run-browser-panel">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs text-gray-600 hover:text-gray-800"
      >
        {open ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
        <Globe className="h-3 w-3 text-indigo-500" />
        <span className="font-medium">{t('browser.panelTitle')}</span>
        <span className="min-w-0 truncate font-mono text-[10px] text-gray-400">{frame?.url || session.url}</span>
      </button>
      {open && (
        <div className="space-y-2 px-2 pb-2">
          {gone ? (
            <p className="text-xs italic text-gray-400">{t('browser.sessionClosed')}</p>
          ) : (
            <>
              <BrowserToolbar
                url={frame?.url || session.url || ''}
                title={frame?.title || session.title || ''}
                sessionId={session.session_id}
                controlling={controlling}
                onToggleControl={done ? undefined : toggleControl}
                onBack={controlling ? () => send({ kind: 'back' }) : undefined}
                onReload={controlling ? () => send({ kind: 'reload' }) : undefined}
                onNavigate={controlling ? navigate : undefined}
              />
              <BrowserViewport
                frame={frame}
                loading={loading}
                controllable={controlling && !done}
                onInput={send}
              />
              {(inputError || (error && !frame)) && (
                <p className="text-xs text-red-600">{inputError || error}</p>
              )}
              {controlling && !done && (
                <p className="text-xs text-gray-400">{t('browser.agentWaits')}</p>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

// How often a run's steering messages are re-read while one of them still
// waits for the next model step.
const STEER_POLL_MS = 3000;

function useRunSteering(runId, done) {
  const [messages, setMessages] = useState([]);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const refresh = useCallback(() => {
    if (!runId) return Promise.resolve();
    return listRunSteering(runId)
      .then(({ data }) => { if (mounted.current) setMessages(data?.messages || []); })
      .catch(() => {});
  }, [runId]);
  useEffect(() => { refresh(); }, [refresh, done]);
  const waiting = messages.some((m) => m.status === 'pending');
  useEffect(() => {
    if (done || !waiting) return undefined;
    const id = setInterval(refresh, STEER_POLL_MS);
    return () => clearInterval(id);
  }, [done, waiting, refresh]);
  return { messages, refresh };
}

// `system` adds to the run's system prompt (only its owner or an admin).
// `switch_model` moves the run to another enabled catalog model from its
// next model call on (the message is the model's `provider/model` id).
const RUN_STEER_MODES = ['inject', 'interrupt', 'system', 'switch_model'];

// The enabled catalog models, read once the picker is first shown.
function useCatalogModels(active) {
  const [models, setModels] = useState(null);
  useEffect(() => {
    if (!active || models !== null) return undefined;
    let alive = true;
    getModelsCatalog()
      .then(({ data }) => { if (alive) setModels(flattenModelCatalog(data)); })
      .catch(() => { if (alive) setModels([]); });
    return () => { alive = false; };
  }, [active, models]);
  return models || [];
}

// `flush`: the box as a strip of the panel that holds it (the docked panel's
// foot), with no frame of its own: it runs to the panel's sides and bottom
// edge and keeps only the padding inside it.
function RunSteer({ runId, done, flush = false }) {
  const { t } = useI18n();
  const { messages, refresh } = useRunSteering(runId, done);
  const [text, setText] = useState('');
  const steerRef = useRef(null);
  // Up to ten lines, then it scrolls (lib/autoGrow.js).
  useEffect(() => { autoGrowTextarea(steerRef.current); }, [text]);
  const [mode, setMode] = useState('inject');
  const [model, setModel] = useState('');
  const [sending, setSending] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const switching = mode === 'switch_model';
  const models = useCatalogModels(switching && !done);
  if (done && messages.length === 0 && !note) return null;

  const send = async () => {
    const body = switching ? model : text.trim();
    if (!body || sending) return;
    setSending(true);
    setError('');
    setNote('');
    try {
      // An interrupted chat turn is carried on by the server: this page does
      // not own the conversation, so it cannot send the next turn itself.
      const { data } = await steerRun(runId, body, mode, { send: mode === 'interrupt' });
      if (switching) {
        setModel('');
        setNote(t('steering.switchQueued', { model: data?.message?.body || body }));
      } else {
        setText('');
      }
      if (data?.next === 'relaunched') {
        setNote(t('steering.relaunched', { run: String(data.next_run_id || '').slice(0, 8) }));
      } else if (data?.next === 'sent') {
        setNote(t('steering.sentAsNextTurn'));
      } else if (data?.next === 'send') {
        setNote(t('steering.sendFromChat'));
      } else if (data?.next === 'none') {
        setNote(t('steering.stoppedOnly'));
      }
      refresh();
    } catch (err) {
      const detail = err?.response?.data?.detail;
      if (err?.response?.status === 409 && detail?.status) {
        setError(t('steering.notRunning', { status: detail.status }));
      } else {
        setError(t('steering.failed', { error: detail?.message || detail || err?.message || '' }));
      }
    } finally {
      setSending(false);
    }
  };

  return (
    <div className={flush ? '' : 'space-y-1.5'} data-testid="run-steer">
      {messages.length > 0 && (
        <div className={`space-y-1 ${flush ? `${DOCK_STEER_PAD} pt-2` : ''}`}>
          <div className="text-[10px] uppercase tracking-wide text-gray-400">{t('steering.history')}</div>
          {messages.map((m) => {
            const caption = steerCaption({ state: m.status, after_step: m.delivered_step });
            return (
              <div key={m.msg_id} className="rounded-md bg-indigo-50 px-2 py-1 text-xs text-indigo-900">
                <div className="whitespace-pre-wrap break-words">{m.body}</div>
                <div className="mt-0.5 flex flex-wrap gap-2 text-[10px] text-indigo-500">
                  {m.mode === 'interrupt' && <span className="font-semibold">{t('steering.interruptTag')}</span>}
                  {m.mode === 'system' && <span className="font-semibold">{t('steering.systemTag')}</span>}
                  {m.mode === 'switch_model' && <span className="font-semibold">{t('steering.switchTag')}</span>}
                  {caption && <span>{t(caption.key, caption.values)}</span>}
                  {m.author_name && <span>{t('steering.by', { name: m.author_name })}</span>}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {!done && (
        <div className={`bg-white space-y-1.5 ${flush ? `${DOCK_STEER_PAD} py-3` : 'rounded-md border border-gray-200 p-2'}`} data-testid="run-steer-form">
          <div className="flex items-center gap-2 text-[11px] text-gray-500">
            <MessageSquarePlus className="h-3 w-3 text-indigo-500" />
            <span className="font-medium">{t('steering.runTitle')}</span>
            <div className="ml-auto inline-flex rounded-full border border-gray-200 bg-gray-50 p-0.5" role="radiogroup">
              {RUN_STEER_MODES.map((m) => (
                <button
                  key={m}
                  type="button"
                  role="radio"
                  aria-checked={mode === m}
                  onClick={() => setMode(m)}
                  className={`px-2 py-0.5 rounded-full text-[10px] font-medium ${
                    mode === m ? 'bg-white text-indigo-700 shadow-sm' : 'text-gray-500 hover:text-gray-700'
                  }`}
                >
                  {t(`steering.modes.${m}`)}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-end gap-2">
            {switching ? (
              <select
                value={model}
                onChange={(e) => setModel(e.target.value)}
                aria-label={t('steering.modelLabel')}
                className="flex-1 rounded border border-gray-200 bg-white px-2 py-1 text-xs focus:outline-none"
              >
                <option value="">{models.length ? t('steering.modelPlaceholder') : t('steering.noModels')}</option>
                {models.map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}
              </select>
            ) : (
            <textarea
              ref={steerRef}
              rows={1}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
              }}
              placeholder={t('steering.inputPlaceholder')}
              className="flex-1 resize-none rounded border border-gray-200 px-2 py-1 text-xs focus:outline-none"
            />
            )}
            <button
              type="button"
              onClick={send}
              disabled={(switching ? !model : !text.trim()) || sending}
              title={t(`steering.modeHints.${mode}`)}
              className="flex h-7 items-center gap-1 rounded-full bg-indigo-600 px-2.5 text-[11px] font-semibold text-white hover:bg-indigo-700 disabled:opacity-40"
            >
              <Send className="h-3 w-3" />
              {t(`steering.modes.${mode}`)}
            </button>
          </div>
        </div>
      )}
      {note && <p className={`text-[11px] text-gray-500 ${flush ? `${DOCK_STEER_PAD} pb-2` : ''}`}>{note}</p>}
      {error && <p className={`text-[11px] text-red-600 ${flush ? `${DOCK_STEER_PAD} pb-2` : ''}`}>{error}</p>}
    </div>
  );
}

/**
 * A run's thoughts, tool calls and text one after another, in the order they
 * happened, instead of grouped. Text the run did not stream (streaming off)
 * arrives only with `done` and is shown at the end.
 */
function RunTimeline({ run, plain = false }) {
  const items = run.timeline || [];
  const streamedText = items.some((item) => item.kind === 'text');
  return (
    <div className="space-y-1.5">
      {items.map((item, i) => {
        if (item.kind === 'thinking') {
          return (
            <div key={i} className="flex items-start gap-1.5">
              <Brain className="w-3 h-3 mt-1 shrink-0 text-violet-500" />
              <pre className={`flex-1 whitespace-pre-wrap break-words text-[11px] text-violet-700 ${plain ? '' : 'bg-violet-50 rounded px-2 py-1'}`}>{item.content}</pre>
            </div>
          );
        }
        if (item.kind === 'tool') {
          const tool = run.tools[item.index];
          return tool ? <ToolRow key={i} tool={tool} /> : null;
        }
        return (
          <pre key={i} className="whitespace-pre-wrap break-words text-xs text-gray-800 leading-relaxed">
            {item.content}
            {!run.done && i === items.length - 1 && <span className="inline-block w-1.5 h-3 align-middle bg-indigo-500 animate-pulse ml-0.5" />}
          </pre>
        );
      })}
      {!streamedText && run.done && run.text && (
        <pre className="whitespace-pre-wrap break-words text-xs text-gray-800 leading-relaxed">{run.text}</pre>
      )}
    </div>
  );
}

// A run as one stream in the order it happened, with no frame or colour
// around it: thoughts, tool calls and text are added at the bottom as they
// come, so the panel reads as output going down, not a box growing.
// The docked panel fills its card to the edges, so it carries the card's
// padding itself: at its sides for the heading and the output, and inside the
// strip at its foot that talks to the run.
const DOCK_PAD = 'px-6 phone:px-3';
const DOCK_STEER_PAD = 'px-4 phone:px-3';

// Who is running: the agent and the run's id. On the docked panel it stays
// above the scrolling output.
function RunHeading({ run }) {
  return (
    <div className="flex items-center gap-2 text-xs text-gray-500" data-testid="live-run-heading">
      <span className={`w-1.5 h-1.5 rounded-full ${run.done ? 'bg-gray-300' : 'bg-indigo-500 animate-pulse'}`} />
      <span className="font-medium text-gray-700">{run.agent_id || 'agent'}</span>
      <span className="font-mono text-[10px] text-gray-400">{String(run.run_id).slice(0, 8)}</span>
    </div>
  );
}

function RunStream({ run, heading = false }) {
  const { t } = useI18n();
  const empty = !(run.timeline || []).length && !run.errors.length;
  return (
    <div className="space-y-1.5" data-testid="live-run-stream">
      {heading && <RunHeading run={run} />}
      <RunTimeline run={run} plain />
      {run.errors.map((e, i) => (
        <div key={i} className="flex items-start gap-1.5 text-xs text-red-600">
          <AlertCircle className="w-3 h-3 mt-0.5 shrink-0" />
          <span className="break-words">{e}</span>
        </div>
      ))}
      {empty && <p className="text-xs text-gray-400 italic">{t('liveRunStream.waitingForTheModel')}</p>}
    </div>
  );
}

function RunBlock({ run, timeline = false, browserSession = false }) {
  const { t } = useI18n();
  const [showThinking, setShowThinking] = useState(false);
  const browserCalls = run.tools.filter((tool) => isBrowserTool(tool.tool)).length;
  const session = useRunBrowserSession(run.run_id, browserCalls, !!browserSession);
  return (
    <div className={`rounded-lg border p-3 space-y-2 ${run.done ? 'border-gray-200 bg-white' : 'border-indigo-200 bg-indigo-50/40'}`}>
      <div className="flex items-center gap-2 text-xs">
        <span className={`w-2 h-2 rounded-full ${run.done ? (run.ok ? 'bg-green-500' : 'bg-red-500') : 'bg-indigo-500 animate-pulse'}`} />
        <span className="font-medium text-gray-700">{run.agent_id || 'agent'}</span>
        <span className="font-mono text-[10px] text-gray-400">{String(run.run_id).slice(0, 8)}</span>
        {run.done && run.duration_ms != null && (
          <span className="text-[10px] text-gray-400 ml-auto">{Math.round(run.duration_ms / 100) / 10}s</span>
        )}
      </div>

      {timeline && <RunTimeline run={run} />}

      {!timeline && run.thinking.length > 0 && (
        <div>
          <button
            type="button"
            onClick={() => setShowThinking((o) => !o)}
            className="flex items-center gap-1.5 text-xs text-gray-500 hover:text-gray-700"
          >
            {showThinking ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
            <Brain className="w-3 h-3 text-violet-500" />
            Thinking ({run.thinking.length})
          </button>
          {showThinking && (
            <div className="mt-1 space-y-1">
              {run.thinking.map((t, i) => (
                <pre key={i} className="whitespace-pre-wrap break-words text-[11px] text-violet-700 bg-violet-50 rounded px-2 py-1">{t}</pre>
              ))}
            </div>
          )}
        </div>
      )}

      {!timeline && run.tools.length > 0 && (
        <div className="space-y-1">
          {run.tools.map((t, i) => <ToolRow key={i} tool={t} />)}
        </div>
      )}

      {session && <RunBrowserPanel session={session} done={run.done} />}

      {run.errors.map((e, i) => (
        <div key={i} className="flex items-start gap-1.5 text-xs text-red-600">
          <AlertCircle className="w-3 h-3 mt-0.5 shrink-0" />
          <span className="break-words">{e}</span>
        </div>
      ))}

      {!timeline && run.text && (
        <pre className="whitespace-pre-wrap break-words text-xs text-gray-800 leading-relaxed">
          {run.text}
          {!run.done && <span className="inline-block w-1.5 h-3 align-middle bg-indigo-500 animate-pulse ml-0.5" />}
        </pre>
      )}
      {!run.text && !run.done && run.tools.length === 0 && run.thinking.length === 0 && (
        <p className="text-xs text-gray-400 italic">{t('liveRunStream.waitingForTheModel')}</p>
      )}

      <RunSteer runId={run.run_id} done={run.done} />
    </div>
  );
}

/**
 * Live panel for a session. Renders nothing when the session has produced no
 * events yet, so it can be dropped above existing content without leaving an
 * empty box on pages where nothing is running.
 *
 * `timeline` shows each run's thoughts, tool calls and text one after another
 * in the order they happened (RunTimeline) instead of grouped; `bare` drops
 * the panel's own frame, for a place that already frames it (a modal).
 * `docked` is the panel as a tab of its own (the task page's Live output): it
 * is always there and fills the height it is given, shows only the runs still
 * going, scrolls their output inside, and keeps the box that talks to the
 * running run pinned at the bottom: a strip across the card's foot, under a
 * line, with no space at its sides or below it. The card that holds it has no
 * padding of its own for that; the panel pads its heading and output itself.
 * With nothing running it says so
 * (`emptyText`, or `waitingText` while `working` says a run has started but
 * nothing has streamed yet).
 */
export default function LiveRunStream({ sessionId, runId = null, seed = null,
                                       title, className = '', timeline = false, bare = false,
                                       docked = false, working = false,
                                       emptyText = '', waitingText = '', browserSession = false }) {
  const { t } = useI18n();
  const { runs, activeCount } = useLiveRunStream(sessionId, { runId, seed });
  const heading = title ?? t('liveRunStream.liveOutput');
  const boxRef = useRef(null);
  // Whether the reader is at the bottom of the panel; only then does new
  // output pull it down. Read on scroll, before the next render changes it.
  const pinnedRef = useRef(true);
  const onScroll = () => {
    const box = boxRef.current;
    if (box) pinnedRef.current = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
  };

  // Follow the tail while something is running, by scrolling the panel's own
  // box only. scrollIntoView scrolled every scrollable ancestor too (the page,
  // a modal), so reading elsewhere while a run streamed kept jumping back.
  useEffect(() => {
    const box = boxRef.current;
    if (box && activeCount > 0 && pinnedRef.current) box.scrollTop = box.scrollHeight;
  }, [runs, activeCount]);

  if (docked) {
    const live = runs.filter((r) => !r.done);
    const current = live[live.length - 1];
    return (
      <div className={`flex flex-col min-h-0 ${className}`} data-testid="live-run-docked">
        <div className={`shrink-0 flex items-center gap-2 mb-3 pt-6 phone:pt-3 ${DOCK_PAD}`}>
          <Radio className={`w-4 h-4 ${live.length ? 'text-indigo-500 animate-pulse' : 'text-gray-400'}`} />
          <h3 className="text-sm font-semibold text-gray-800 truncate">{heading}</h3>
          {live.length > 0 && (
            <span className="text-[10px] font-medium text-indigo-600 bg-indigo-50 border border-indigo-200 rounded-full px-2 py-0.5">
              {live.length} running
            </span>
          )}
        </div>
        {/* The current run's agent and id stay put; only its output scrolls.
            Runs going at the same time each get their line in the stream. */}
        {current && live.length === 1 && (
          <div className={`shrink-0 mb-2 ${DOCK_PAD}`}><RunHeading run={current} /></div>
        )}
        <div ref={boxRef} onScroll={onScroll} data-testid="live-run-box"
          className={`flex-1 min-h-0 space-y-4 overflow-y-auto overscroll-contain ${DOCK_PAD} ${current ? 'pb-3' : 'pb-6 phone:pb-3'}`}>
          {live.length === 0 ? (
            <p className="h-full flex items-center justify-center text-sm text-gray-400 text-center px-4">
              {working ? waitingText : emptyText}
            </p>
          ) : live.map((r) => <RunStream key={r.run_id} run={r} heading={live.length > 1} />)}
        </div>
        {current && (
          <div className="shrink-0 border-t border-gray-200" data-testid="live-run-steer">
            <RunSteer key={current.run_id} runId={current.run_id} done={current.done} flush />
          </div>
        )}
      </div>
    );
  }

  if (!sessionId || runs.length === 0) return null;

  return (
    <div className={`${bare ? '' : 'bg-white rounded-xl shadow-sm border border-gray-100 p-4'} ${className}`}>
      <div className="flex items-center gap-2 mb-3">
        <Radio className={`w-4 h-4 ${activeCount > 0 ? 'text-indigo-500 animate-pulse' : 'text-gray-400'}`} />
        <h3 className="text-sm font-semibold text-gray-800">{heading}</h3>
        {activeCount > 0 && (
          <span className="text-[10px] font-medium text-indigo-600 bg-indigo-50 border border-indigo-200 rounded-full px-2 py-0.5">
            {activeCount} running
          </span>
        )}
      </div>
      <div ref={boxRef} onScroll={onScroll} data-testid="live-run-box"
        className="space-y-2 max-h-[28rem] overflow-y-auto overscroll-contain">
        {runs.map((r) => <RunBlock key={r.run_id} run={r} timeline={timeline} browserSession={browserSession} />)}
      </div>
    </div>
  );
}
