import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { autoGrowTextarea } from '../../lib/autoGrow';
import ReactFlow, {
  Background,
  Controls,
  MiniMap,
  applyNodeChanges,
  applyEdgeChanges,
} from 'reactflow';
import 'reactflow/dist/style.css';
import {
  RefreshCw, Boxes, GitBranch, Sparkles, Save, Eraser,
  PanelRightClose, PanelRightOpen,
  Send, PlusCircle, Trash2, Network, X, Pencil, Square,
  FileText, Globe, MessageSquarePlus, Maximize2, Minimize2,
} from 'lucide-react';
import {
  getProjectGraph, saveProjectGraph, resetProjectGraph, relayoutProjectGraph,
  getProjectGraphMessages, clearProjectGraphMessages, streamProjectGraphChat,
  stopProjectGraphChat,
} from '../../api';
import AgentTranscript from '../chat/AgentTranscript';
import ViewModeToggle from '../chat/ViewModeToggle';
import { useChatViewMode } from '../chat/viewMode';
import { agentMessage, applyTurnEvent, settleTurn } from '../chat/turnEvents';
import { genId } from '../chat/turnState';
import { graphChangeEvent, graphChatMessages, isGraphBuilderTool } from './graphChatTrace';
import ContextMeter from '../ContextMeter';
import ComposerBox from '../chat/ComposerBox';
import { COMPOSER_SEND_CLS, COMPOSER_SIDE_TEXTAREA_CLS, COMPOSER_STOP_CLS } from '../chat/composerStyles';
import ChatSessionList, { ChatSessionsToggle } from '../ChatSessionList';
import { useChatSessions } from '../chatSessions';
import { hasContextReading, useContextUsage } from '../contextUsage';
import { useI18n } from '../../i18n';
import { usePageChatHost } from '../pageChat/pageChat';
import { useThemeColors } from '../../lib/themeColors';
import ConfirmModal from '../ConfirmModal';

// `icon` (a lucide component), `borderStyle`, and `radius` are optional per-kind
// tweaks; styleNode applies them. Most kinds are a plain rounded box.
// Colors come from the --graph-* vars in index.css so a theme switch repaints
// the boxes without re-styling the nodes.
const KIND_STYLE = {
  frontend:  { bg: 'var(--graph-frontend-bg)',  border: 'var(--graph-frontend-border)' },
  backend:   { bg: 'var(--graph-backend-bg)',   border: 'var(--graph-backend-border)' },
  datastore: { bg: 'var(--graph-datastore-bg)', border: 'var(--graph-datastore-border)' },
  // External system / third party: a dashed "outside the boundary" box with a globe.
  external:  { bg: 'var(--graph-external-bg)',  border: 'var(--graph-external-border)', icon: Globe, borderStyle: 'dashed' },
  module:    { bg: 'var(--graph-module-bg)',    border: 'var(--graph-module-border)' },
  project:   { bg: 'var(--graph-project-bg)',   border: 'var(--graph-project-border)' },
  task:      { bg: 'var(--graph-task-bg)',      border: 'var(--graph-task-border)' },
  subtask:   { bg: 'var(--graph-module-bg)',    border: 'var(--graph-module-border)' },
  decision:  { bg: 'var(--graph-decision-bg)',  border: 'var(--graph-decision-border)' },
  actor:     { bg: 'var(--graph-actor-bg)',     border: 'var(--graph-actor-border)' },
  // Artifact / document / output (process view): a warm "paper" sheet with a file
  // icon and squared corners so it reads as a tangible deliverable.
  artifact:  { bg: 'var(--graph-artifact-bg)',  border: 'var(--graph-artifact-border)', icon: FileText, radius: 3 },
  empty:     { bg: 'var(--graph-empty-bg)',     border: 'var(--graph-empty-border)' },
};

// Who built what is on the canvas. A view nobody built ('auto') is empty and has no badge.
const SOURCE_BADGE = {
  manual:    { label: 'Edited', cls: 'bg-amber-100 text-amber-700' },
  generated: { label: 'AI-built', cls: 'bg-violet-100 text-violet-700' },
};

function styleNode(n) {
  const kind = n.data?.kind || 'module';
  const s = KIND_STYLE[kind] || KIND_STYLE.module;
  const name = n.data?.name ?? n.data?.label ?? n.id;
  const subtitle = n.data?.subtitle;
  const group = n.data?.group || '';
  const Icon = s.icon;
  return {
    ...n,
    data: {
      name, kind, subtitle, group,
      label: (
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6, lineHeight: 1.2 }}>
          {Icon ? <Icon style={{ width: 13, height: 13, color: s.border, flexShrink: 0, marginTop: 1 }} /> : null}
          <div style={{ minWidth: 0 }}>
            <div style={{ fontWeight: 600, fontSize: 12 }}>{name}</div>
            {subtitle ? <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>{subtitle}</div> : null}
          </div>
        </div>
      ),
    },
    style: {
      background: s.bg, border: `1.5px ${s.borderStyle || 'solid'} ${s.border}`,
      borderRadius: s.radius ?? 10,
      // react-flow's default node color is a hard-coded near-black.
      color: 'var(--text-primary)',
      padding: '6px 10px', width: 200, fontSize: 12,
    },
  };
}

function toRawNode(n) {
  return {
    id: n.id, type: 'default', position: n.position,
    data: { label: n.data?.name ?? n.id, kind: n.data?.kind || 'module', subtitle: n.data?.subtitle || '', group: n.data?.group || '' },
  };
}

// Kinds offered in the manual editor (mirror the kinds the Architect agent uses).
const NODE_KINDS = ['frontend', 'backend', 'datastore', 'external', 'module',
                    'task', 'subtask', 'decision', 'actor', 'artifact'];

// A node id that doesn't collide with any existing node.
function uniqueNodeId(nodes) {
  const taken = new Set(nodes.map((n) => n.id));
  let i = nodes.length + 1;
  let id = `node-${i}`;
  while (taken.has(id)) { i += 1; id = `node-${i}`; }
  return id;
}

// Build an edge with the same shape the agent/back-end produces, so manual and
// AI-built edges save and render identically.
function makeEdge(source, target, label = '') {
  return {
    id: `${source}->${target}`, source, target, label,
    animated: true, markerEnd: { type: 'arrowclosed' },
  };
}

// ── Inspector for the selected node/edge (manual editing) ──────────────────
// The canvas's dot grid, as the flow canvas draws it (FlowCanvas.jsx): a
// theme token, so it stays visible in the dark theme too.
const CANVAS_COLOR_SPEC = { gridDot: ['--neutral-300', '#cbd5e1'] };

const FIELD = 'w-full text-sm border border-gray-300 rounded-md px-2 py-1.5 focus:outline-none';

function GraphInspector({ sel, node, edge, nodes, onPatchNode, onPatchEdge, onDelete, onClose }) {
  const { t } = useI18n();
  if (!sel) return null;
  // The selection was deleted out from under us — nothing to show.
  if (sel.kind === 'node' && !node) return null;
  if (sel.kind === 'edge' && !edge) return null;

  const nameOf = (id) => nodes.find((n) => n.id === id)?.data?.name || id;

  return (
    // Never taller than the canvas: its fields scroll inside it. On a phone,
    // where a canvas on its side is short and every field is 16px, the node's
    // four fields go two by two in a wider panel.
    <div className="absolute top-3 right-3 z-20 w-64 phone:w-[min(26rem,calc(100%-1.5rem))] max-h-[calc(100%-1.5rem)] flex flex-col bg-white rounded-lg border border-gray-200 shadow-lg">
      <div className="flex shrink-0 items-center justify-between px-3 py-2 border-b border-gray-100">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-gray-700">
          <Pencil className="w-3.5 h-3.5 text-indigo-500" /> {sel.kind === 'node' ? t('flowProjectGraph.editNode') : t('flowProjectGraph.editEdge')}
        </div>
        <button onClick={onClose} className="text-gray-400 hover:text-gray-600" title={t('flowProjectGraph.close')}><X className="w-4 h-4" /></button>
      </div>

      <div className="min-h-0 overflow-y-auto p-3 space-y-3 phone:space-y-2">
        {sel.kind === 'node' ? (
          <div className="space-y-3 phone:space-y-0 phone:grid phone:grid-cols-2 phone:gap-2">
            <div>
              <label className="block text-[11px] font-medium text-gray-500 mb-1">{t('flowProjectGraph.name')}</label>
              <input className={FIELD} value={node.data?.name || ''} autoFocus
                onChange={(e) => onPatchNode({ name: e.target.value })} />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-gray-500 mb-1">{t('flowProjectGraph.kind')}</label>
              <select className={FIELD} value={node.data?.kind || 'module'}
                onChange={(e) => onPatchNode({ kind: e.target.value })}>
                {NODE_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-medium text-gray-500 mb-1">{t('flowProjectGraph.subtitle')}</label>
              <input className={FIELD} value={node.data?.subtitle || ''}
                placeholder={t('flowProjectGraph.optionalDetail')}
                onChange={(e) => onPatchNode({ subtitle: e.target.value })} />
            </div>
            <div>
              <label className="block text-[11px] font-medium text-gray-500 mb-1">{t('flowProjectGraph.groupCluster')}</label>
              <input className={FIELD} value={node.data?.group || ''}
                placeholder={t('flowProjectGraph.keepsRelatedNodesTogether')}
                onChange={(e) => onPatchNode({ group: e.target.value })} />
            </div>
          </div>
        ) : (
          <>
            <div className="text-[11px] text-gray-500">
              <span className="font-medium text-gray-700">{nameOf(edge.source)}</span>
              <span className="mx-1">→</span>
              <span className="font-medium text-gray-700">{nameOf(edge.target)}</span>
            </div>
            <div>
              <label className="block text-[11px] font-medium text-gray-500 mb-1">{t('flowProjectGraph.label')}</label>
              <input className={FIELD} value={edge.label || ''} autoFocus
                placeholder={t('flowProjectGraph.optional')}
                onChange={(e) => onPatchEdge({ label: e.target.value })} />
            </div>
          </>
        )}

        <button onClick={onDelete}
          className="w-full flex items-center justify-center gap-1.5 text-xs font-medium text-red-600 border border-red-200 hover:bg-red-50 rounded-md px-2 py-1.5">
          <Trash2 className="w-3.5 h-3.5" /> {t(sel.kind === 'node' ? 'flowProjectGraph.deleteNode' : 'flowProjectGraph.deleteEdge')}
        </button>
      </div>
    </div>
  );
}

function ProjectGraph({ projectId }) {
  const canvasColors = useThemeColors(CANVAS_COLOR_SPEC);
  const { t } = useI18n();
  const [view, setView] = useState('process');   // process view first
  const [nodes, setNodes] = useState([]);
  const [edges, setEdges] = useState([]);
  const [source, setSource] = useState('auto');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);        // a chat/generate run is active
  const [stopping, setStopping] = useState(false); // a stop request is in flight
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  // Current selection for the inspector: { kind: 'node'|'edge', id } | null.
  const [sel, setSel] = useState(null);

  // Chat
  const [messages, setMessages] = useState([]);   // the transcript, in the Chat page's message shape
  const [streamingId, setStreamingId] = useState(null);
  const [viewMode, setViewMode] = useChatViewMode('side');
  // The architect chat re-sends its transcript every turn, so a long build
  // walks into the model's context ceiling. The meter under the composer shows
  // how close it is; Clear chat is the way back.
  const { usage: contextUsage, observe: observeContext, reset: resetContext } = useContextUsage();
  const [input, setInput] = useState('');
  const abortRef = useRef(null);
  // The architect is the page chat on this tab: the toolbar's toggle and the
  // corner launcher open the same floating panel, and the chat below is drawn
  // into it. Its state stays here, so closing the panel loses nothing.
  const chatHost = usePageChatHost({ title: t('flowProjectGraph.architectChat') });
  const openChat = chatHost.setOpen;
  // The thread store key the server reports for this view's chat, and the
  // history list it opens in place of the transcript.
  const [chatRef, setChatRef] = useState(null);
  const [sessionsKey, setSessionsKey] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const sessionHistory = useChatSessions(chatRef, sessionsKey);

  const onNodesChange = useCallback((changes) => {
    setNodes((nds) => applyNodeChanges(changes, nds));
    if (changes.some((c) => c.type === 'position' || c.type === 'remove')) setDirty(true);
    const removed = changes.filter((c) => c.type === 'remove').map((c) => c.id);
    if (removed.length) setSel((s) => (s && s.kind === 'node' && removed.includes(s.id) ? null : s));
  }, []);
  const onEdgesChange = useCallback((changes) => {
    setEdges((eds) => applyEdgeChanges(changes, eds));
    if (changes.some((c) => c.type === 'remove')) setDirty(true);
    const removed = changes.filter((c) => c.type === 'remove').map((c) => c.id);
    if (removed.length) setSel((s) => (s && s.kind === 'edge' && removed.includes(s.id) ? null : s));
  }, []);

  const applyGraph = useCallback((data) => {
    setNodes((data.nodes || []).map(styleNode));
    setEdges(data.edges || []);
    setSource(data.source || 'auto');
    setDirty(false);
  }, []);

  // Live, incremental application of a single node/edge from the build stream.
  const applyLiveNode = useCallback((node) => {
    setNodes((nds) => {
      const styled = styleNode(node);
      const i = nds.findIndex((n) => n.id === node.id);
      if (i >= 0) { const c = [...nds]; c[i] = styled; return c; }
      return [...nds, styled];
    });
    setSource('generated');
    setDirty(false);
  }, []);
  const applyLiveEdge = useCallback((edge) => {
    setEdges((eds) => {
      const i = eds.findIndex((e) => e.id === edge.id);
      if (i >= 0) { const c = [...eds]; c[i] = { ...c[i], ...edge }; return c; }  // relabel/upsert
      return [...eds, edge];
    });
  }, []);

  // Live removal of a node (and its edges) / a single edge from the build stream.
  const applyLiveDeleteNode = useCallback((id, edgeIds = []) => {
    setNodes((nds) => nds.filter((n) => n.id !== id));
    setEdges((eds) => eds.filter((e) => e.source !== id && e.target !== id
      && !(edgeIds || []).includes(e.id)));
    setSel((s) => (s && s.kind === 'node' && s.id === id ? null : s));
  }, []);
  const applyLiveDeleteEdge = useCallback((id) => {
    setEdges((eds) => eds.filter((e) => e.id !== id));
    setSel((s) => (s && s.kind === 'edge' && s.id === id ? null : s));
  }, []);

  // ── Manual editing ────────────────────────────────────────────────────────
  const rfRef = useRef(null);            // the ReactFlow instance (for placement)
  const canvasWrapRef = useRef(null);    // the canvas viewport element

  const onNodeClick = useCallback((_e, node) => setSel({ kind: 'node', id: node.id }), []);
  const onEdgeClick = useCallback((_e, edge) => setSel({ kind: 'edge', id: edge.id }), []);
  const onPaneClick = useCallback(() => setSel(null), []);

  // Draw an edge when the user connects two node handles.
  const onConnect = useCallback((params) => {
    if (!params.source || !params.target || params.source === params.target) return;
    setEdges((eds) => {
      const id = `${params.source}->${params.target}`;
      if (eds.some((e) => e.id === id)) return eds;
      return [...eds, makeEdge(params.source, params.target)];
    });
    setDirty(true);
  }, []);

  // Add a fresh node near the centre of the current viewport and select it.
  const addNode = useCallback(() => {
    let position = { x: 80, y: 80 };
    try {
      const inst = rfRef.current, el = canvasWrapRef.current;
      if (inst && el && inst.screenToFlowPosition) {
        const r = el.getBoundingClientRect();
        position = inst.screenToFlowPosition({ x: r.left + r.width / 2, y: r.top + r.height / 2 });
      }
    } catch { /* fall back to the default corner position */ }
    const id = uniqueNodeId(nodes);
    const raw = {
      id, type: 'default', position,
      data: { name: t('flowProjectGraph.newNode'), kind: view === 'process' ? 'task' : 'module', subtitle: '', group: '' },
    };
    setNodes((nds) => [...nds, styleNode(raw)]);
    setSel({ kind: 'node', id });
    setDirty(true);
  }, [nodes, t, view]);

  // Patch the selected node's editable fields and re-style it (label rebuilds).
  const patchNode = useCallback((patch) => {
    setNodes((nds) => nds.map((n) => (
      n.id === sel?.id ? styleNode({ ...n, data: { ...n.data, ...patch } }) : n
    )));
    setDirty(true);
  }, [sel]);

  const patchEdge = useCallback((patch) => {
    setEdges((eds) => eds.map((e) => (e.id === sel?.id ? { ...e, ...patch } : e)));
    setDirty(true);
  }, [sel]);

  // Delete the current selection (a node also drops its connected edges).
  const deleteSelected = useCallback(() => {
    if (!sel) return;
    if (sel.kind === 'node') {
      setNodes((nds) => nds.filter((n) => n.id !== sel.id));
      setEdges((eds) => eds.filter((e) => e.source !== sel.id && e.target !== sel.id));
    } else {
      setEdges((eds) => eds.filter((e) => e.id !== sel.id));
    }
    setSel(null);
    setDirty(true);
  }, [sel]);

  // Promise chain rather than try/await: the lint rule cannot tell that no
  // state is set before the first await of an async function with a catch.
  // The effect calls this directly (`loading` starts true); user-triggered
  // reloads go through `load`, which raises the busy flag first.
  const fetchGraph = useCallback((v) => (
    Promise.all([
      getProjectGraph(projectId, v),
      getProjectGraphMessages(projectId, v).catch(() => ({ data: { messages: [], trace: [] } })),
    ])
      .then(([g, m]) => {
        setError('');
        applyGraph(g.data);
        // The rich trace (thinking + tool/graph steps) restores the full
        // session; the bare user/assistant transcript is the fallback.
        setMessages(graphChatMessages(m.data));
        setChatRef(m.data.chat_ref || null);
        setHistoryOpen(false);
      })
      .catch((e) => {
        setError(e?.response?.data?.detail || e.message || t('flowProjectGraph.loadFailed'));
        setNodes([]); setEdges([]); setMessages([]);
      })
      .finally(() => setLoading(false))
  ), [projectId, applyGraph, t]);

  const load = useCallback((v) => {
    setLoading(true);
    setError('');
    return fetchGraph(v);
  }, [fetchGraph]);

  useEffect(() => { fetchGraph(view); }, [view, fetchGraph]);

  // Drive one build turn over the SSE stream.
  const runChat = useCallback(async (message) => {
    if (!message.trim() || busy) return;
    setBusy(true);
    setError('');
    openChat(true);
    const replyId = genId();
    setMessages((list) => [...list, { id: genId(), role: 'user', content: message }, agentMessage({ id: replyId })]);
    setStreamingId(replyId);
    const patch = (fn) => setMessages((list) => list.map((m) => (m.id === replyId ? fn(m) : m)));
    const change = (ev) => {
      const entry = graphChangeEvent(ev);
      if (entry) patch((m) => applyTurnEvent(m, entry));
    };
    let stopped = false;
    const ac = new AbortController();
    abortRef.current = ac;
    try {
      await streamProjectGraphChat({
        projectId, view, message, signal: ac.signal,
        onEvent: (ev) => {
          observeContext(ev);
          switch (ev.type) {
            case 'meta':
              if (ev.run_id) patch((m) => ({ ...m, run_id: ev.run_id }));
              break;
            case 'tool_start':
            case 'tool_end':
            case 'tool_error':
              // graph-builder tools surface as their own node/edge events; show
              // only inspection tools here to avoid noise.
              if (!isGraphBuilderTool(ev.tool)) patch((m) => applyTurnEvent(m, ev));
              break;
            case 'graph_node':
              applyLiveNode(ev.node);
              change(ev);
              break;
            case 'graph_edge':
              applyLiveEdge(ev.edge);
              change(ev);
              break;
            case 'graph_node_delete':
              applyLiveDeleteNode(ev.id, ev.edges);
              change(ev);
              break;
            case 'graph_edge_delete':
              applyLiveDeleteEdge(ev.id);
              change(ev);
              break;
            case 'graph_layout':
              // Re-position existing nodes to keep clusters/edges readable as
              // the graph grows (positions computed server-side).
              setNodes((nds) => nds.map((n) => (ev.positions?.[n.id] ? { ...n, position: ev.positions[n.id] } : n)));
              break;
            case 'graph_clear':
              setNodes([]); setEdges([]);
              patch((m) => ({
                ...m,
                timeline: [...(m.timeline || []), {
                  type: 'tool', tool: t('flowProjectGraph.clearedGraph'), input: '', output: null, status: 'ok',
                }],
              }));
              break;
            case 'thinking':
            case 'native_reasoning':
              // Log markers: the reasoning itself arrives as think events.
              break;
            case 'error':
              patch((m) => ({
                ...m, error: true,
                content: m.content ? `${m.content}\n\n${ev.error || 'error'}` : (ev.error || 'error'),
              }));
              break;
            case 'stopped':
              stopped = true;
              break;
            case 'message':
              if (ev.content) patch((m) => settleTurn({ ...m, run_id: ev.run_id || m.run_id }, { content: ev.content }));
              break;
            default:
              patch((m) => applyTurnEvent(m, ev));
              break;
          }
        },
      });
    } catch (e) {
      if (e.name !== 'AbortError') {
        patch((m) => ({ ...m, error: true, content: m.content || e.message || t('flowProjectGraph.chatFailed') }));
      }
    } finally {
      patch((m) => {
        const settled = settleTurn(m);
        if (stopped && !(settled.content || '').trim()) return { ...settled, content: t('flowProjectGraph.stoppedByYou') };
        return settled;
      });
      setStreamingId(null);
      setBusy(false);
      setStopping(false);
      abortRef.current = null;
      setSessionsKey((k) => k + 1);
    }
  }, [busy, projectId, view, applyLiveNode, applyLiveEdge, applyLiveDeleteNode,
      applyLiveDeleteEdge, observeContext, openChat, t]);

  useEffect(() => () => { if (abortRef.current) abortRef.current.abort(); }, []);

  const onSend = useCallback(() => {
    const m = input.trim();
    if (!m) return;
    setInput('');
    if (textareaRef.current) textareaRef.current.style.height = 'auto';
    runChat(m);
  }, [input, runChat]);

  // Generate rebuilds the whole graph through the agent: asked for again in a
  // modal, as Reset is.
  const [confirmGenerate, setConfirmGenerate] = useState(false);
  const onGenerate = useCallback(() => {
    setConfirmGenerate(false);
    runChat(view === 'process'
      ? t('flowProjectGraph.buildProcessPrompt')
      : t('flowProjectGraph.buildArchitecturePrompt'));
  }, [runChat, t, view]);

  // Stop the in-flight run server-side. Because the agent runs detached from the
  // SSE connection, aborting the fetch alone won't stop it — we must cancel the
  // task on the backend; the stream then closes with the partial result intact.
  const stopChat = useCallback(async () => {
    if (!busy || stopping) return;
    setStopping(true);
    try {
      await stopProjectGraphChat(projectId);
    } catch (e) {
      setError(e?.response?.data?.detail || e.message || t('flowProjectGraph.stopFailed'));
      setStopping(false);
    }
  }, [busy, stopping, projectId, t]);

  const handleSave = useCallback(async () => {
    setSaving(true); setError('');
    try {
      const payload = { nodes: nodes.map(toRawNode), edges: edges.map((e) => ({ ...e })) };
      const res = await saveProjectGraph(projectId, view, payload);
      setSource(res.data.source || 'manual');
      setDirty(false);
    } catch (e) {
      setError(e?.response?.data?.detail || e.message || 'Save failed');
    } finally { setSaving(false); }
  }, [projectId, view, nodes, edges]);

  // Reset throws the canvas and its chat away: asked for again in a modal.
  const [confirmReset, setConfirmReset] = useState(false);
  const handleReset = useCallback(async () => {
    setConfirmReset(false);
    setError('');
    try {
      await resetProjectGraph(projectId, view);
      await clearProjectGraphMessages(projectId, view).catch(() => {});
      await load(view);
    } catch (e) {
      setError(e?.response?.data?.detail || e.message || 'Reset failed');
    }
  }, [projectId, view, load]);

  // Re-arrange the current canvas with the connection-aware layered layout.
  const handleRelayout = useCallback(async () => {
    if (nodes.length === 0) return;
    setError('');
    try {
      const payload = { nodes: nodes.map(toRawNode), edges: edges.map((e) => ({ ...e })) };
      const res = await relayoutProjectGraph(projectId, view, payload);
      setNodes((res.data.nodes || []).map(styleNode));
      setEdges(res.data.edges || []);
      setDirty(true);
    } catch (e) {
      setError(e?.response?.data?.detail || e.message || 'Re-layout failed');
    }
  }, [projectId, view, nodes, edges]);

  // Clear the conversation and start a fresh chat session (the backend rotates
  // the session so the agent's context resets and a new run-thread begins in
  // Messages). The graph is left untouched.
  const clearChat = useCallback(async () => {
    if (busy) return;
    setError('');
    try {
      await clearProjectGraphMessages(projectId, view);
      setMessages([]);
      resetContext();
      setSessionsKey((k) => k + 1);
    } catch (e) {
      setError(e?.response?.data?.detail || e.message || 'Clear chat failed');
    }
  }, [projectId, view, busy, resetContext]);

  const pickSession = useCallback(async (session) => {
    if (session.active) { setHistoryOpen(false); return; }
    const data = await sessionHistory.activate(session.id);
    if (!data) return;
    setMessages(graphChatMessages(data));
    setError('');
    resetContext();
    setHistoryOpen(false);
  }, [sessionHistory, resetContext]);

  const toggleHistory = useCallback(() => {
    setHistoryOpen((open) => {
      if (!open) sessionHistory.reload();
      return !open;
    });
  }, [sessionHistory]);

  const styledNodes = useMemo(() => nodes, [nodes]);

  // Fill the remaining height of the scrolling ancestor so the card ends exactly
  // where the page does — no leftover strip of page scroll under the canvas. The
  // offset is measured inside that scroller (not against the viewport) so it is
  // the same whether or not the page happens to be scrolled while we measure,
  // and the scroller's own bottom padding is left free for the card to sit in.
  const rootRef = useRef(null);
  const [height, setHeight] = useState(0);
  // The canvas, with its buttons, can take the whole screen: laid over the
  // page (z-[45]: over the top bar and the menu column, z-40, and under the
  // page chat's button and panel, z-[46], so the chat still opens over it).
  // Escape or the button again puts it back; either way the graph is fitted
  // to the new size.
  const [fullScreen, setFullScreen] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => rfRef.current?.fitView({ padding: 0.2 }), 60);
    if (!fullScreen) return () => clearTimeout(id);
    const onKey = (e) => { if (e.key === 'Escape') setFullScreen(false); };
    document.addEventListener('keydown', onKey);
    return () => { clearTimeout(id); document.removeEventListener('keydown', onKey); };
  }, [fullScreen]);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return undefined;

    let scroller = el.parentElement;
    while (scroller && scroller !== document.body) {
      const oy = getComputedStyle(scroller).overflowY;
      if (oy === 'auto' || oy === 'scroll') break;
      scroller = scroller.parentElement;
    }

    const measure = () => {
      if (!rootRef.current) return;
      const rect = rootRef.current.getBoundingClientRect();
      const padBottom = rootRef.current.parentElement
        ? parseFloat(getComputedStyle(rootRef.current.parentElement).paddingBottom) || 0
        : 0;
      let avail;
      if (scroller && scroller !== document.body) {
        const top = rect.top - scroller.getBoundingClientRect().top + scroller.scrollTop;
        avail = scroller.clientHeight - top;
      } else {
        avail = window.innerHeight - rect.top;
      }
      setHeight(Math.max(360, Math.floor(avail - padBottom)));
    };

    measure();
    window.addEventListener('resize', measure);
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    if (ro && scroller) ro.observe(scroller);
    return () => {
      window.removeEventListener('resize', measure);
      if (ro) ro.disconnect();
    };
  }, []);

  // Autoscroll the chat feed.
  const feedRef = useRef(null);
  useEffect(() => {
    if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
  }, [messages]);

  // Auto-grow the chat input (same behaviour as the main Chat page).
  const textareaRef = useRef(null);
  // Up to ten lines, then it scrolls (lib/autoGrow.js); follows the text
  // so a box emptied after a send shrinks back too.
  const resizeTextarea = useCallback(() => autoGrowTextarea(textareaRef.current), []);
  useEffect(() => { resizeTextarea(); }, [input, resizeTextarea]);

  const TABS = [
    { key: 'process', label: t('flowProjectGraph.tabs.process'), icon: GitBranch },
    { key: 'architecture', label: t('flowProjectGraph.tabs.architecture'), icon: Boxes },
  ];
  const badge = SOURCE_BADGE[source];
  const anyBusy = loading || busy;
  const emptyCanvas = nodes.length === 0 && !loading;

  return (
    <div ref={rootRef}
      className={fullScreen
        ? 'fixed inset-0 z-[45] bg-white overflow-hidden flex flex-col pt-safe pb-safe px-safe'
        : 'bg-white rounded-xl border border-gray-200 overflow-hidden flex flex-col'}
      style={{ height: fullScreen ? undefined : (height || undefined) }}>
      {confirmGenerate && (
        <ConfirmModal
          title={t('flowProjectGraph.generateConfirmTitle', { view: t(`flowProjectGraph.tabs.${view}`) })}
          confirmLabel={t('flowProjectGraph.generate')}
          cancelLabel={t('common.cancel')}
          icon={Sparkles}
          onConfirm={onGenerate}
          onCancel={() => setConfirmGenerate(false)}
        >
          {t('flowProjectGraph.generateConfirmBody')}
        </ConfirmModal>
      )}
      {confirmReset && (
        <ConfirmModal
          title={t('flowProjectGraph.resetConfirmTitle', { view: t(`flowProjectGraph.tabs.${view}`) })}
          confirmLabel={t('flowProjectGraph.reset')}
          cancelLabel={t('common.cancel')}
          icon={Eraser}
          danger
          onConfirm={handleReset}
          onCancel={() => setConfirmReset(false)}
        >
          {t('flowProjectGraph.resetConfirmBody')}
        </ConfirmModal>
      )}
      <div className="flex items-center justify-between px-4 py-3 border-b border-gray-200 flex-wrap gap-2">
        <div className="flex items-center gap-2">
          <div className="flex gap-1">
            {TABS.map(({ key, label, icon: Icon }) => (
              <button key={key} onClick={() => setView(key)}
                className={`flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
                  view === key ? 'bg-indigo-50 text-indigo-600' : 'text-gray-500 hover:text-gray-700 hover:bg-gray-50'}`}>
                <Icon className="w-4 h-4" /> {label}
              </button>
            ))}
          </div>
          {badge && <span className={`text-[11px] px-2 py-0.5 rounded-full font-medium ${badge.cls}`}>{badge.label}</span>}
          {dirty && <span className="text-[11px] text-amber-600">{t('flowProjectGraph.unsaved')}</span>}
        </div>

        {/* On a phone, held either way, the actions keep their icons alone
            (the name is the tooltip), so the row fits the screen. */}
        <div className="flex flex-wrap items-center gap-1.5 phone:gap-1 phone:[&>button]:px-2">
          <button onClick={() => setConfirmGenerate(true)} disabled={anyBusy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium text-violet-600 hover:bg-violet-50 disabled:opacity-50"
            title={t('flowProjectGraph.letTheAgentBuildThe')}>
            <Sparkles className={`w-4 h-4 ${busy ? 'animate-pulse' : ''}`} /> <span className="phone:hidden">{busy ? t('flowProjectGraph.building') : t('flowProjectGraph.generate')}</span>
          </button>
          <button onClick={addNode} disabled={anyBusy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium text-gray-600 hover:bg-gray-50 disabled:opacity-40"
            title={t('flowProjectGraph.addANodeManuallyThen')}>
            <PlusCircle className="w-4 h-4" /> <span className="phone:hidden">{t('flowProjectGraph.addNode')}</span></button>
          <button onClick={handleSave} disabled={saving || !dirty}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm font-medium text-indigo-600 hover:bg-indigo-50 disabled:opacity-40"
            title={t('flowProjectGraph.saveEdits')}><Save className="w-4 h-4" /> <span className="phone:hidden">{t('flowProjectGraph.save')}</span></button>
          <button onClick={handleRelayout} disabled={anyBusy || nodes.length === 0}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm text-gray-500 hover:bg-gray-50 disabled:opacity-40"
            title={t('flowProjectGraph.autoArrangeNodesConnectionAware')}><Network className="w-4 h-4" /> <span className="phone:hidden">{t('flowProjectGraph.arrange')}</span></button>
          <button onClick={() => setConfirmReset(true)} disabled={anyBusy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm text-gray-500 hover:bg-gray-50 disabled:opacity-40"
            title={t('flowProjectGraph.clearTheGraphAndChat')}><Eraser className="w-4 h-4" /> <span className="phone:hidden">{t('flowProjectGraph.reset')}</span></button>
          <button onClick={() => load(view)} disabled={anyBusy}
            className="flex items-center gap-1.5 px-3 py-1.5 rounded-md text-sm text-gray-500 hover:bg-gray-50 disabled:opacity-50"
            title={t('flowProjectGraph.reload')}><RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /></button>
          {/* One toggle for the chat, in the same place whether it opens or
              hides it. */}
          <button onClick={chatHost.toggle} aria-pressed={chatHost.open}
            className="px-3 py-1.5 rounded-md text-sm text-gray-500 hover:bg-gray-50"
            title={chatHost.open ? t('flowProjectGraph.hideChat') : t('flowProjectGraph.showChat')}>
            {chatHost.open ? <PanelRightClose className="w-4 h-4" /> : <PanelRightOpen className="w-4 h-4" />}
          </button>
          {/* The whole screen for the canvas. */}
          <button onClick={() => setFullScreen((v) => !v)} aria-pressed={fullScreen}
            className="inline-flex items-center px-3 py-1.5 rounded-md text-sm text-gray-500 hover:bg-gray-50"
            title={fullScreen ? t('flowProjectGraph.exitFullScreen') : t('flowProjectGraph.fullScreen')}
            aria-label={fullScreen ? t('flowProjectGraph.exitFullScreen') : t('flowProjectGraph.fullScreen')}>
            {fullScreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {error ? <div className="px-4 py-3 text-sm text-red-600 bg-red-50 border-b border-red-100">{error}</div> : null}

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 flex flex-col relative">
          <div ref={canvasWrapRef} className="flex-1 min-h-0 relative">
            {emptyCanvas && (
              <div className="absolute inset-0 z-10 flex items-center justify-center pointer-events-none">
                <div className="text-center text-gray-400">
                  <GitBranch className="w-8 h-8 mx-auto mb-2 opacity-40" />
                  <div className="text-sm font-medium">{t('flowProjectGraph.noDataYet')}</div>
                  <div className="text-xs mt-1 max-w-xs">{t('flowProjectGraph.describeYourProjectInThe')} <span className="text-violet-500 font-medium">{t('flowProjectGraph.generate')}</span>{t('flowProjectGraph.or')} <span className="text-gray-600 font-medium">{t('flowProjectGraph.addNode')}</span> to build the {view} graph by hand.</div>
                </div>
              </div>
            )}
            <ReactFlow
              nodes={styledNodes} edges={edges}
              onNodesChange={onNodesChange} onEdgesChange={onEdgesChange}
              onConnect={onConnect} onInit={(inst) => { rfRef.current = inst; }}
              onNodeClick={onNodeClick} onEdgeClick={onEdgeClick} onPaneClick={onPaneClick}
              deleteKeyCode={['Backspace', 'Delete']}
              fitView fitViewOptions={{ padding: 0.2 }} minZoom={0.2}
              proOptions={{ hideAttribution: true }}>
              <Background gap={24} size={2.5} color={canvasColors.gridDot} />
              <Controls showInteractive={false} />
              <MiniMap pannable zoomable nodeStrokeWidth={2} />
            </ReactFlow>
            <GraphInspector
              sel={sel}
              node={sel?.kind === 'node' ? nodes.find((n) => n.id === sel.id) : null}
              edge={sel?.kind === 'edge' ? edges.find((e) => e.id === sel.id) : null}
              nodes={nodes}
              onPatchNode={patchNode}
              onPatchEdge={patchEdge}
              onDelete={deleteSelected}
              onClose={() => setSel(null)}
            />
          </div>
          <div className="px-4 py-2 text-xs text-gray-400 border-t border-gray-100">
            {view === 'process'
              ? 'Business/process flow. Chat to build it, or edit by hand: Add node, drag a node’s handle to connect, click to edit, Delete to remove. Save to keep your edits.'
              : 'Technical structure. Chat to build it, or edit by hand: Add node, drag a node’s handle to connect, click to edit, Delete to remove. Save to keep your edits.'}
          </div>
        </div>

        {chatHost.tools && createPortal(
          <>
            {messages.length > 0 && !historyOpen && (
              <button onClick={clearChat} disabled={busy} title={t('entityChat.clearChat')} aria-label={t('entityChat.clear')}
                className="inline-flex items-center gap-1 px-1 py-0.5 rounded-md text-[11px] font-normal text-gray-400 hover:text-indigo-600 hover:bg-gray-50 disabled:opacity-40">
                <MessageSquarePlus className="w-3.5 h-3.5 phone:w-4 phone:h-4" /> <span className="phone:hidden">{t('entityChat.clear')}</span>
              </button>
            )}
            {sessionHistory.hasHistory && (
              <ChatSessionsToggle open={historyOpen} count={sessionHistory.count} disabled={busy} onToggle={toggleHistory} />
            )}
            {messages.length > 0 && !historyOpen && <ViewModeToggle viewMode={viewMode} onChange={setViewMode} small />}
          </>,
          chatHost.tools,
        )}
        {chatHost.slot && createPortal(
          <div className="flex-1 min-h-0 flex flex-col bg-white">
            {historyOpen ? (
              <ChatSessionList
                sessions={sessionHistory.sessions}
                working={sessionHistory.working}
                error={sessionHistory.error}
                onPick={pickSession}
                onDelete={(session) => sessionHistory.remove(session.id)}
                onClose={() => setHistoryOpen(false)}
                className="flex-1 min-h-0 overflow-y-auto px-3 py-2"
              />
            ) : (<>
            <div ref={feedRef} className="flex-1 min-h-0 overflow-y-auto px-3 py-2 space-y-2">
              {messages.length === 0 && !busy ? (
                <div className="text-xs text-gray-400 mt-2">
                  Describe the project or the flow you want — e.g. <span className="italic">{t('flowProjectGraph.customerSubmitsAnOrderPayment')}</span> The agent adds each node to the canvas live as you go.
                </div>
              ) : null}
              {messages.length > 0 && (
                <AgentTranscript
                  messages={messages}
                  viewMode={viewMode}
                  streamingId={streamingId}
                  compact
                  onAction={busy ? null : runChat}
                />
              )}
              {busy ? <div className="text-[11px] text-violet-400 animate-pulse">{stopping ? 'stopping…' : 'working…'}</div> : null}
            </div>

            <div className="border-t border-gray-100 p-3">
              <ComposerBox
                actions={busy ? (
                  <button onClick={stopChat} disabled={stopping}
                    title={t('flowProjectGraph.stopTheCurrentRun')}
                    className={COMPOSER_STOP_CLS}>
                    <Square className="w-3 h-3" fill="currentColor" />
                  </button>
                ) : (
                  <button onClick={onSend} disabled={!input.trim()}
                    title={t('flowProjectGraph.sendEnter')}
                    className={COMPOSER_SEND_CLS}>
                    <Send className="w-3.5 h-3.5" />
                  </button>
                )}
                hint={busy ? (stopping ? 'Stopping…' : 'Press ■ to stop the run') : null}
                footerRight={hasContextReading(contextUsage)
            ? <ContextMeter usage={contextUsage} onClear={busy ? null : clearChat} compact /> : null}
              >
                <textarea
                  ref={textareaRef}
                  rows={1}
                  value={input}
                  disabled={busy}
                  onChange={(e) => { setInput(e.target.value); resizeTextarea(); }}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); onSend(); } }}
                  placeholder={`Message the architect… (${view})`}
                  className={COMPOSER_SIDE_TEXTAREA_CLS}
                />
              </ComposerBox>
            </div>
            </>)}
          </div>,
          chatHost.slot,
        )}
      </div>
    </div>
  );
}

export default ProjectGraph;
