import { useState, useEffect, useRef, useCallback } from 'react';
import { ArrowUpRight, ChevronDown, ChevronUp, FlaskConical, Maximize2, Repeat, Zap, Bot } from 'lucide-react';
import { DELEGATION_TOOLS, SKILL_TOOL, shortText, fmtDurationMs, plainMarkdown, preview } from './processUtils';
import { toolInline } from './toolFormatters';
import { toolErrorText, toolStatus } from './toolStatus';
import ToolStatusMark from './ToolStatusMark';
import ProcessNode from './ProcessNode';
import ProcessStepModal, { ToolCallDetail } from './ProcessStepModal';
import StepText from './StepText';
import SaveAsEvalCaseDialog from './evals/SaveAsEvalCaseDialog';
import { getMessageInsights } from '../api';
import { useI18n } from '../i18n';

// Shared agent-process flow renderer. Originally built for the Chat page's
// Process panel; now also drives the Task execution tab and the Message
// insights tab so every surface shows the same flow of execution.
//
// Each item in `messageRuns` is one agent invocation:
// { message_id, run_id, agent_id, timestamp, input, output,
//   tools: [{tool, input, output, step}], reasoning: [{content, step}],
//   inbound_tokens, outbound_tokens, total_tokens, tool_calls, duration_ms,
//   status?, channel?, error? }  — the last three are optional run metadata
// (present on task runs) rendered as extra badges.

export function TokenPill({ label, value, title = '' }) {
  return (
    <span
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-gray-100 text-gray-600 text-[10px] font-medium whitespace-nowrap"
      title={title || undefined}
    >
      {label}: {value ?? 0}
    </span>
  );
}

// Run timestamps arrive as ISO strings (utc_iso) — render as local time.
// Anything Date can't parse is shown as-is.
function fmtTimestamp(ts) {
  if (!ts) return '';
  const d = new Date(String(ts));
  return Number.isNaN(d.getTime()) ? String(ts) : d.toLocaleString();
}


// The run log keeps only the head of a long tool result, so the fields are read
// with a pattern when the JSON no longer parses. The input is logged as a
// Python dict, hence either quote.
function field(text, name) {
  const m = new RegExp(`['"]${name}['"]\\s*:\\s*['"]([^'"]+)['"]`).exec(String(text || ''));
  return m ? m[1] : '';
}

function parseDelegation(tc) {
  let data = null;
  try { data = JSON.parse(String(tc.output || '')); } catch { /* truncated in the log */ }
  const out = data && typeof data === 'object' ? data : {};
  return {
    runId: out.run_id || field(tc.output, 'run_id'),
    // The result names the agent that ran; the call may name a role (@coder).
    agent: out.agent?.name || out.agent_id || field(tc.output, 'agent_id') || field(tc.input, 'agent_id'),
    output: typeof out.output === 'string' ? out.output : field(tc.output, 'output'),
    failed: out.ok === false || /^\s*\{\s*"ok"\s*:\s*false/.test(String(tc.output || '')),
  };
}

// A run still in progress carries the worker's steps as they happen
// (chat/processLive.js): drawn as a run row of its own, without a fetch.
function liveRun(d) {
  return {
    message_id: d.run_id,
    run_id: d.run_id,
    agent_id: d.agent_name || d.agent_id,
    input: d.input,
    output: d.output,
    tools: d.tools || [],
    reasoning: d.reasoning || [],
    tool_calls: (d.tools || []).length,
    duration_ms: d.duration_ms,
    status: d.running ? 'running' : d.ok === false ? 'failed' : 'completed',
    error: d.error || '',
  };
}

// The delegated run in the modal: the stored run once the delegation is over,
// the worker's steps as they stream while it runs. A run with nothing stored
// (no log on this machine) still shows the call's input and result.
function DelegatedRunDetail({ tc, live, runId, streaming }) {
  const { t } = useI18n();
  const [runs, setRuns] = useState(null);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!runId || streaming) return undefined;
    let cancelled = false;
    getMessageInsights(runId)
      .then((r) => { if (!cancelled) setRuns(r.data?.message_runs || []); })
      .catch((e) => { if (!cancelled) setError(e?.response?.data?.detail || t('processGraph.delegatedRunUnavailable')); });
    return () => { cancelled = true; };
  }, [runId, streaming, t]);
  const stored = !streaming && runs?.length ? runs : null;
  const graphRuns = stored || (live ? [liveRun(live)] : null);
  if (graphRuns) {
    return (
      <ProcessGraph messageRuns={graphRuns} titleByAgent showDetailsLink={false} followLast={Boolean(live?.running)} />
    );
  }
  if (runId && !error && runs === null) {
    return <p className="ah-wait text-xs text-gray-400 italic">{t('processGraph.loadingDelegatedRun')}</p>;
  }
  return (
    <div className="space-y-3">
      {error && <p className="text-xs text-red-600">{error}</p>}
      <ToolCallDetail tc={tc} />
    </div>
  );
}

// A delegated run inside the run that asked for it: a card like a tool call's,
// with the result on it; a click opens the delegated run's own steps in a
// modal, drawn with the same graph, so a delegation nested in it opens the
// same way. While the turn is live the card and the modal grow with each step
// the worker takes; once it is over the stored run replaces what the stream
// carried, which may be missing steps (a page opened mid-run, a worker on
// another machine). The card and the modal link to the run's own page.
export function DelegatedRunNode({ tc, flush = false }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const live = tc.delegation || null;
  const parsed = parseDelegation(tc);
  const runId = parsed.runId || live?.run_id || '';
  const agentName = parsed.agent || live?.agent_name || live?.agent_id;
  const output = parsed.output || live?.output || '';
  const failed = parsed.failed || live?.ok === false;
  const streaming = Boolean(live && (live.running || !runId));
  const lastTool = live?.running ? (live.tools || []).at(-1) : null;
  const task = live?.input || field(tc.input, 'input') || tc.input;
  const title = t('processGraph.delegatedTo', { agent: agentName || '…' });
  const runLink = (testId) => runId && (
    <a
      href={`/messages/${runId}`}
      onClick={(e) => e.stopPropagation()}
      className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] text-indigo-500 hover:text-indigo-700 shrink-0"
      data-testid={testId}
    >
      <ArrowUpRight className="w-3 h-3" /> {t('processGraph.openRun')}
    </a>
  );
  return (
    <>
      <div
        role="button"
        tabIndex={0}
        onClick={(e) => { if (!e.target.closest('a, button')) setOpen(true); }}
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setOpen(true); } }}
        title={t('processGraph.openFull')}
        className={`group/step ${flush ? 'border-y' : 'rounded-lg border'} border-indigo-200 bg-indigo-50/40 px-2.5 py-2 cursor-pointer transition-shadow hover:shadow-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-300`}
        data-testid="delegated-run"
      >
        <div className="flex items-center gap-2">
          <Repeat className="w-3.5 h-3.5 text-indigo-500 shrink-0" />
          <span className="text-[11px] font-semibold text-indigo-700 truncate">{title}</span>
          {live?.running && (
            <span className="flex gap-1 shrink-0">
              {[0, 150, 300].map((d) => (
                <span key={d} className="w-1 h-1 bg-indigo-400 rounded-full animate-bounce" style={{ animationDelay: `${d}ms` }} />
              ))}
            </span>
          )}
          {failed && (
            <span className="text-[10px] px-1.5 py-0.5 rounded-full font-medium bg-red-100 text-red-700 shrink-0">{t('processGraph.failed')}</span>
          )}
          <span className="ml-auto flex items-center gap-2 shrink-0">
            {runLink('delegated-run-link')}
            <Maximize2 className="w-3 h-3 text-gray-400 opacity-0 group-hover/step:opacity-100 group-focus-visible/step:opacity-100" />
          </span>
        </div>
        <div className="mt-1 text-[11px] leading-4 text-gray-600 line-clamp-3 break-words">
          {output ? preview(plainMarkdown(output), 300)
            : lastTool ? [lastTool.tool, toolInline(lastTool.tool, lastTool.input)].filter(Boolean).join(' · ')
              : preview(task, 300)}
        </div>
      </div>
      {open && (
        <ProcessStepModal title={title} labelColor="text-indigo-700" actions={runLink('delegated-run-modal-link')} onClose={() => setOpen(false)}>
          <DelegatedRunDetail tc={tc} live={live} runId={runId} streaming={streaming} />
        </ProcessStepModal>
      )}
    </>
  );
}

// How a delegation went, for its dot: the worker's run while it is live, then
// what the call returned.
function delegationStatus(tc) {
  const live = tc.delegation || null;
  if (live?.running) return 'running';
  if (parseDelegation(tc).failed || live?.ok === false) return 'error';
  return toolStatus(tc);
}

// One step of a run on the run's line. The line comes down from the run's
// block along its steps, and each step has a dot on it, beside the step's
// heading. A tool call's dot says how the call went (ToolStatusMark: blinking
// while it runs, green once it succeeded, red when it failed), so a failed
// call is seen down the line without reading a card; a step that is no call
// (the input, a thought, the output) has a hollow one. `status` is the
// call's; `last` ends the line at this step's dot.
function RunStep({ status = null, last = false, children }) {
  return (
    <div className="relative pl-5" data-testid="run-step">
      {/* From the gap over the step (the block's lower edge for the first
          one) to the next step, or to this step's dot when it is the last. */}
      <div className={`absolute left-[5px] -top-2 w-px bg-gray-300 ${last ? 'h-6' : 'bottom-0'}`} />
      {status ? (
        <ToolStatusMark status={status} size="w-[9px] h-[9px]" className="absolute left-px top-3" />
      ) : (
        <span className="absolute left-px top-3 w-[9px] h-[9px] rounded-full border border-gray-400 bg-white" data-testid="run-step-dot" />
      )}
      {children}
    </div>
  );
}

const RUN_STATUS_CLS = {
  running: 'bg-blue-100 text-blue-700',
  completed: 'bg-green-100 text-green-700',
  failed: 'bg-red-100 text-red-700',
  error: 'bg-red-100 text-red-700',
  stopped: 'bg-gray-100 text-gray-500',
};

// A run is a block, and its steps hang under it on a line of their own, a dot
// per step (RunStep). The runs themselves have no line between them: the dot
// and the line are a run's steps'.
// `nested`: the graph of a delegated run, drawn inside its parent's step,
// edge to edge. There is no room for a line there, so a tool call keeps the
// dot inside its card.
// `newestFirst`: the latest step on top (the task page), each step keeping
// its number in the run order.
export default function ProcessGraph({
  messageRuns = [], showDetailsLink = true, titleByAgent = false, evalCaseWorkspace = undefined, nested = false,
  followLast = true, newestFirst = false,
}) {
  const { t } = useI18n();
  // "To eval case" is offered where the host passes a workspace for it (the
  // Chat page's process panel); `null` is a valid "no workspace" choice.
  const showEvalCase = evalCaseWorkspace !== undefined;
  const [caseRunId, setCaseRunId] = useState(null);
  const [expandedNodes, setExpandedNodes] = useState(() => new Set(messageRuns.map((_, idx) => idx)));
  const lastNodeRef = useRef(null);
  const prevLengthRef = useRef(null);

  const toggleNode = useCallback((idx) => {
    setExpandedNodes((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }, []);

  const expandAll = useCallback(() => {
    setExpandedNodes(new Set(messageRuns.map((_, idx) => idx)));
  }, [messageRuns]);

  const collapseAll = useCallback(() => {
    setExpandedNodes(new Set());
  }, []);

  // `followLast`: bring the newest step into view as steps arrive (the chat
  // panel); the task page leaves the scroll where the reader put it.
  useEffect(() => {
    if (!messageRuns.length || nested || !followLast) return;
    const isFirst = prevLengthRef.current === null;
    prevLengthRef.current = messageRuns.length;
    lastNodeRef.current?.scrollIntoView({ behavior: isFirst ? 'instant' : 'smooth', block: 'nearest' });
  }, [messageRuns.length, nested, followLast]);

  if (!messageRuns.length) {
    return <p className="text-xs text-gray-500 italic">{t('processGraph.noProcessMessageDataYet')}</p>;
  }
  return (
    <div className="space-y-2">
      {messageRuns.length > 1 && !nested && (
        <div className="flex items-center gap-2 pb-1">
          <button
            onClick={expandAll}
            className="text-[10px] text-indigo-600 hover:underline"
          >
            {t('processGraph.expandAll')}
          </button>
          <span className="text-gray-300 text-[10px]">·</span>
          <button
            onClick={collapseAll}
            className="text-[10px] text-gray-400 hover:underline"
          >
            {t('processGraph.collapseAll')}
          </button>
        </div>
      )}
      {(newestFirst ? [...messageRuns].reverse() : messageRuns).map((mr, pos) => {
        const idx = newestFirst ? messageRuns.length - 1 - pos : pos;
        const key = mr.message_id || idx;
        // A delegated run's block always shows its steps: the delegation card
        // around it is what folds.
        const isExpanded = nested || expandedNodes.has(idx);
        const hasNext = pos < messageRuns.length - 1;
        const tools = mr.tools || [];
        const toolCount = Number(mr.tool_calls || tools.length || 0);
        const toolNames = Array.from(
          new Set(
            tools
              .map((t) => String(t?.tool || '').trim())
              .filter(Boolean)
          )
        );
        return (
          <div
            key={key}
            ref={idx === messageRuns.length - 1 ? lastNodeRef : null}
            className="relative"
          >
            {/* Inside a delegation card the block and its steps run edge to
                edge, with no side lines or rounded corners. */}
            <div
              {...(nested ? {} : {
                role: 'button',
                tabIndex: 0,
                onClick: () => toggleNode(idx),
                onKeyDown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleNode(idx); } },
              })}
              className={`w-full text-left border-indigo-100 bg-indigo-50 p-3 ${
                nested ? 'border-y' : 'rounded-lg border hover:bg-indigo-100 transition-colors cursor-pointer'
              }`}
            >
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <div className="text-xs font-semibold text-indigo-800 shrink-0">#{idx + 1}</div>
                  {titleByAgent && mr.agent_id ? (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-600 text-white text-xs font-semibold shrink-0 max-w-full">
                      <Bot className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{mr.agent_id}</span>
                    </span>
                  ) : (
                    <div className="font-medium text-sm text-indigo-900 truncate">
                      {shortText(mr.input || 'Message', 100)}
                    </div>
                  )}
                  {/* A run made on a subtask, shown on its parent's flow. */}
                  {mr.subtask && (
                    <span className="text-xs text-indigo-700 truncate min-w-0" title={mr.subtask.title}>
                      {mr.subtask.key ? `${mr.subtask.key} · ` : ''}{mr.subtask.title}
                    </span>
                  )}
                </div>
                <div className="flex items-center gap-2 flex-shrink-0">
                  {mr.status && (
                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${RUN_STATUS_CLS[mr.status] || 'bg-gray-100 text-gray-500'}`}>
                      {mr.status}
                    </span>
                  )}
                  {mr.channel && (
                    <span className="px-1.5 py-0.5 rounded text-[10px] font-medium bg-slate-100 text-slate-600">
                      {mr.channel}
                    </span>
                  )}
                  <span className="text-[10px] text-indigo-600">{fmtTimestamp(mr.timestamp)}</span>
                  {nested ? null : isExpanded ? (
                    <ChevronUp className="w-3.5 h-3.5 text-indigo-500" />
                  ) : (
                    <ChevronDown className="w-3.5 h-3.5 text-indigo-500" />
                  )}
                </div>
              </div>
              <div
                className="text-xs text-indigo-800 mb-2"
                style={{
                  display: '-webkit-box',
                  WebkitLineClamp: titleByAgent ? 1 : 2,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                }}
              >
                {mr.agent_id && !titleByAgent && (
                  <span className="inline-flex items-center px-1.5 py-0.5 rounded bg-indigo-100 text-indigo-700 text-[10px] font-medium mr-1">
                    {mr.agent_id}
                  </span>
                )}
                <span>
                  {titleByAgent
                    ? shortText(plainMarkdown(mr.output) || t('processGraph.noResponseYet'), 120)
                    : (plainMarkdown(mr.output) || t('processGraph.noResponseYet'))}
                </span>
              </div>
              <div className="flex items-center gap-1.5 mb-2 min-h-[18px] flex-wrap">
                {(() => {
                  const skillNames = toolNames.filter((n) => n === SKILL_TOOL);
                  const regularNames = toolNames.filter((n) => n !== SKILL_TOOL);
                  return (
                    <>
                      {skillNames.length > 0 && (
                        <>
                          <span className="text-[10px] text-violet-600 font-medium">{t('processGraph.skill')}</span>
                          {skillNames.map((name) => (
                            <span key={name} className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded text-[10px] font-semibold bg-violet-100 text-violet-700 border border-violet-200">
                              <Zap className="w-2.5 h-2.5" />{name}
                            </span>
                          ))}
                          {regularNames.length > 0 && <span className="text-gray-200 text-[10px]">|</span>}
                        </>
                      )}
                      {regularNames.length > 0 ? (
                        <>
                          <span className="text-[10px] text-indigo-700 font-medium">{t('processGraph.tools')}</span>
                          {regularNames.slice(0, 3).map((name) => (
                            <span key={name} className="inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium bg-amber-100 text-amber-700">
                              {name}
                            </span>
                          ))}
                          {regularNames.length > 3 && (
                            <span className="text-[10px] text-amber-700">+{regularNames.length - 3}</span>
                          )}
                        </>
                      ) : skillNames.length === 0 ? (
                        <span className="text-[10px] text-gray-400">{t('processGraph.noTools')}</span>
                      ) : null}
                    </>
                  );
                })()}
              </div>
              {/* One line when it fits: the tokens, then tool calls and time,
                  then the link on the right. On a narrow panel the groups
                  wrap as wholes (tools and time never part); the link goes
                  under them. */}
              <div className="flex flex-wrap items-center gap-x-1 gap-y-1" data-testid="run-stats">
                <div className="flex flex-wrap gap-1" data-testid="run-stats-tokens">
                  <TokenPill label={t('processGraph.in')} value={mr.inbound_tokens} />
                  <TokenPill label={t('processGraph.out')} value={mr.outbound_tokens} />
                  <TokenPill label={t('processGraph.total')} value={mr.total_tokens} />
                </div>
                <div className="flex shrink-0 gap-1" data-testid="run-stats-run">
                  <TokenPill label={t('processGraph.tools2')} value={toolCount} />
                  <TokenPill label={t('processGraph.duration')} value={fmtDurationMs(mr.duration_ms)} />
                </div>
                {mr.run_id && (showDetailsLink || showEvalCase) && (
                  <div className="ml-auto flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
                    {showEvalCase && mr.status !== 'running' && (
                      <button
                        type="button"
                        onClick={(e) => { e.stopPropagation(); setCaseRunId(mr.run_id); }}
                        title={t('messageDetails.toEvalCaseHint')}
                        className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] text-indigo-500 hover:text-indigo-700"
                      >
                        <FlaskConical className="w-3 h-3" /> {t('messageDetails.toEvalCase')}
                      </button>
                    )}
                    {showDetailsLink && (
                      <a
                        href={`/messages/${mr.run_id}`}
                        onClick={(e) => e.stopPropagation()}
                        className="inline-flex items-center gap-1 whitespace-nowrap text-[11px] text-indigo-500 hover:text-indigo-700"
                      >
                        <ArrowUpRight className="w-3 h-3" /> {t('processGraph.viewFullDetails')}
                      </a>
                    )}
                  </div>
                )}
              </div>
            </div>
            {isExpanded && (() => {
              // A step on the run's line, or as it is inside a delegation card.
              const step = (key, node, { status = null, last = false } = {}) => (
                nested ? node : <RunStep key={key} status={status} last={last}>{node}</RunStep>
              );
              return (
              <div className={`mt-2 space-y-2 ${nested && !hasNext ? 'pb-2.5' : ''}`}>
                {step('input', (
                <ProcessNode
                  key="input"
                  flush={nested}
                  label={t('processGraph.input')}
                  labelColor="text-blue-700"
                  borderColor="border-blue-200"
                  bgColor="bg-blue-50"
                >
                  <div className="text-[11px] text-gray-700 whitespace-pre-wrap break-words">
                    {mr.input || '(empty)'}
                  </div>
                </ProcessNode>
                ))}
                {/* Thoughts and tool calls share one step counter (ChatStreamCallback._step),
                    so merging by step renders them in true execution order. Entries without
                    a step (older runs) sink to the end, keeping their original order. Thoughts
                    are numbered by thought order only — tools (their result) don't advance it. */}
                {(() => {
                  const merged = [
                    ...(mr.reasoning || []).map((r, rIdx) => ({ kind: 'thought', step: r.step, key: `r-${rIdx}`, item: r })),
                    ...(mr.tools || []).map((t, tIdx) => ({ kind: 'tool', step: t.step, key: `t-${tIdx}`, item: t })),
                  ].sort((a, b) => (a.step ?? Infinity) - (b.step ?? Infinity));
                  let thoughtNo = 0;
                  merged.forEach((s) => { if (s.kind === 'thought') { thoughtNo += 1; s.thoughtNo = thoughtNo; } });
                  return merged.map((entry) => {
                    if (entry.kind === 'thought') {
                      const r = entry.item;
                      return step(entry.key, (
                        <ProcessNode
                          flush={nested}
                          key={entry.key}
                          label={`Thought · step ${entry.thoughtNo}`}
                          labelColor="text-violet-700"
                          borderColor="border-violet-200"
                          bgColor="bg-violet-50"
                          hint={preview(r.content)}
                        >
                          <div className="text-[11px] text-gray-700 whitespace-pre-wrap break-words">
                            {r.content || '(empty)'}
                          </div>
                        </ProcessNode>
                      ));
                    }
                    const tc = entry.item;
                    if (DELEGATION_TOOLS.has(tc.tool)) {
                      return step(entry.key, <DelegatedRunNode key={entry.key} tc={tc} flush={nested} />,
                        { status: delegationStatus(tc) });
                    }
                    if (tc.tool === SKILL_TOOL) {
                      return step(entry.key, (
                        <ProcessNode
                          flush={nested}
                          key={entry.key}
                          label={t('processGraph.skillRetrieved')}
                          labelColor="text-violet-800"
                          borderColor="border-violet-300"
                          bgColor="bg-violet-50"
                          hint={preview(tc.input || tc.output)}
                          tool={tc}
                          statusMark={nested}
                        >
                          {tc.input && (
                            <div className="text-[11px] text-violet-700 whitespace-pre-wrap break-all">
                              <span className="text-violet-400">{t('processGraph.id')}</span> {tc.input}
                            </div>
                          )}
                          {tc.output && (
                            <div className="text-[11px] text-violet-900 whitespace-pre-wrap break-all">
                              {tc.output}
                            </div>
                          )}
                        </ProcessNode>
                      ), { status: toolStatus(tc) });
                    }
                    // think/plan tools carry their content as the input and merely
                    // echo it back as output, so the "in:" line is redundant noise.
                    const isReasoningTool = tc.tool === 'think' || tc.tool === 'plan';
                    const errorText = toolErrorText(tc);
                    return step(entry.key, (
                      <ProcessNode
                        flush={nested}
                        key={entry.key}
                        label={`Tool: ${tc.tool || 'tool'}`}
                        labelColor="text-amber-700"
                        borderColor="border-amber-200"
                        bgColor="bg-amber-50"
                        hint={toolInline(tc.tool, tc.input)}
                        tool={tc}
                        statusMark={nested}
                      >
                        {/* A failed call says why first, so the four lines of the card
                            show it whatever the length of the input. */}
                        {errorText && (
                          <div className="text-[11px] text-red-700 whitespace-pre-wrap break-words" data-testid="tool-error">
                            <span className="font-medium">{t('processGraph.error')}:</span> {errorText}
                          </div>
                        )}
                        {!isReasoningTool && tc.input && (
                          <div className="text-[11px] text-gray-700 whitespace-pre-wrap break-all">
                            <span className="text-gray-500">{t('processGraph.in2')}</span> {tc.input}
                          </div>
                        )}
                        {(tc.output || (isReasoningTool && tc.input)) && (
                          <div className={`text-[11px] whitespace-pre-wrap break-all ${errorText ? 'text-gray-600' : 'text-emerald-700'}`}>
                            <span className={errorText ? 'text-gray-500' : 'text-emerald-600'}>{t('processGraph.out2')}</span> {tc.output || tc.input}
                          </div>
                        )}
                      </ProcessNode>
                    ), { status: toolStatus(tc) });
                  });
                })()}
                {step('output', (
                <ProcessNode
                  key="output"
                  flush={nested}
                  label={t('processGraph.output')}
                  labelColor="text-green-700"
                  borderColor="border-green-200"
                  bgColor="bg-green-50"
                >
                  <StepText text={mr.output} />
                </ProcessNode>
                ), { last: !mr.error })}
                {mr.error && step('error', (
                  <ProcessNode
                    key="error"
                    flush={nested}
                    label={t('processGraph.error')}
                    labelColor="text-red-700"
                    borderColor="border-red-200"
                    bgColor="bg-red-50"
                  >
                    <div className="text-[11px] text-red-700 whitespace-pre-wrap break-words">
                      {mr.error}
                    </div>
                  </ProcessNode>
                ), { status: 'error', last: true })}
              </div>
              );
            })()}
          </div>
        );
      })}
      {caseRunId && (
        <SaveAsEvalCaseDialog
          runId={caseRunId}
          workspace={evalCaseWorkspace || undefined}
          onClose={() => setCaseRunId(null)}
        />
      )}
    </div>
  );
}
