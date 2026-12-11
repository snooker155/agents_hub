import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Loader, RefreshCw, X } from 'lucide-react';
import { getRuntimeLogs } from '../../api/localModels';
import { useI18n } from '../../i18n';
import { errorDetail } from '../toast';

const POLL_MS = 3000;
const LINES = 1000;
// A line that says something went wrong: llama-server's level letter, a
// Python level name, a traceback.
const ERROR_LINE = /(^\S+\s+E\s)|\b(ERROR|CRITICAL)\b|^Traceback|^\w+(\.\w+)*(Error|Exception): /;
const WARN_LINE = /(^\S+\s+W\s)|\bWARNING\b/;

const lineClass = (line) => (ERROR_LINE.test(line) ? 'text-red-400' : WARN_LINE.test(line) ? 'text-amber-300' : 'text-gray-300');

/**
 * The log of the hub's model runtime (the Local tab of the Models page).
 *
 * Two kinds of source in one picker: the runtime itself (what it downloaded,
 * loaded, unloaded and what failed), and each model's own server (llama-server
 * or a speech worker) from the last time the model was loaded, or tried. That
 * second one is where a load that failed says why. Read again every few
 * seconds while open; the view follows the end unless scrolled up.
 */
export default function RuntimeLogModal({ initialModel = '', onClose }) {
  const { t } = useI18n();
  const [model, setModel] = useState(initialModel);
  // What was read last, and for which source: a change of source shows the
  // loader until its own answer is in.
  const [shown, setShown] = useState({ model: null, data: null, error: '' });
  const [nonce, setNonce] = useState(0);
  const [copied, setCopied] = useState(false);
  const boxRef = useRef(null);
  const stickRef = useRef(true);

  const read = useCallback((m) => getRuntimeLogs(m || undefined, LINES).then(
    ({ data }) => ({ data: data || {}, error: '' }),
    (e) => ({ data: null, error: errorDetail(e) }),
  ), []);

  useEffect(() => {
    let cancelled = false;
    const tick = () => read(model).then((next) => {
      if (cancelled) return;
      // A read that failed keeps the text already on screen.
      setShown((prev) => ({ model, error: next.error, data: next.data || (prev.model === model ? prev.data : null) }));
    });
    tick();
    const id = setInterval(tick, POLL_MS);
    return () => { cancelled = true; clearInterval(id); };
  }, [model, read, nonce]);

  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose?.(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const loading = shown.model !== model;
  const data = loading ? null : shown.data;
  const text = data?.text || '';

  useEffect(() => {
    const el = boxRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [text, loading]);

  const onScroll = (e) => {
    const el = e.currentTarget;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  const pick = (value) => {
    stickRef.current = true;
    setModel(value);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // No clipboard here (an insecure origin): the text can still be selected.
    }
  };

  // The models that have a log, and the one asked for even when the list
  // does not name it (a runtime that does not answer lists none).
  const models = shown.data?.models || [];
  const names = models.map((m) => m.name);
  const options = model && !names.includes(model) ? [{ name: model }, ...models] : models;
  const mark = (m) => (m.failed ? ` · ${t('localModels.logs.failed')}` : m.loaded ? ` · ${t('localModels.logs.loaded')}` : '');
  const headBtn = 'flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-gray-700 text-xs text-gray-300 hover:text-white hover:border-gray-500 disabled:opacity-50';

  return (
    <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 p-2 sm:p-4" data-testid="runtime-log-modal"
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="bg-gray-950 rounded-xl shadow-2xl w-full max-w-5xl h-[85vh] flex flex-col border border-gray-800">
        <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-gray-800 flex-wrap">
          <div className="flex items-center gap-2 min-w-0 flex-wrap">
            <span className="text-gray-200 text-sm font-semibold">{t('localModels.logs.title')}</span>
            <select value={model} onChange={(e) => pick(e.target.value)} data-testid="runtime-log-source"
              aria-label={t('localModels.logs.source')}
              className="bg-gray-900 border border-gray-700 rounded-lg px-2 py-1 text-xs text-gray-200 max-w-[60vw] sm:max-w-xs focus:outline-none">
              <option value="">{t('localModels.logs.runtime')}</option>
              {options.map((m) => <option key={m.name} value={m.name}>{m.name}{mark(m)}</option>)}
            </select>
          </div>
          <div className="flex items-center gap-1.5">
            <button type="button" onClick={() => setNonce((n) => n + 1)} className={headBtn} title={t('common.refresh')}>
              {loading ? <Loader className="w-3.5 h-3.5 animate-spin" /> : <RefreshCw className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">{t('common.refresh')}</span>
            </button>
            <button type="button" onClick={copy} disabled={!text} className={headBtn} title={t('localModels.logs.copy')}>
              {copied ? <Check className="w-3.5 h-3.5 text-green-400" /> : <Copy className="w-3.5 h-3.5" />}
              <span className="hidden sm:inline">{copied ? t('localModels.logs.copied') : t('localModels.logs.copy')}</span>
            </button>
            <button type="button" onClick={onClose} className="text-gray-500 hover:text-gray-300 ml-1" title={t('common.close')}>
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>
        {shown.error && !loading && <p className="px-4 pt-2 text-xs text-red-400" data-testid="runtime-log-error">{shown.error}</p>}
        {data?.offline && <p className="px-4 pt-2 text-xs text-amber-300">{t('localModels.logs.offline')}</p>}
        <p className="px-4 pt-2 text-[11px] text-gray-500">
          {model ? t('localModels.logs.modelHint') : t('localModels.logs.runtimeHint')}
        </p>
        <div ref={boxRef} onScroll={onScroll} className="flex-1 overflow-auto px-4 py-3" data-testid="runtime-log-text">
          {loading ? (
            <p className="ah-wait flex items-center gap-2 text-xs text-gray-400"><Loader className="w-3.5 h-3.5 animate-spin" /> {t('localModels.loading')}</p>
          ) : !text ? (
            !shown.error && <p className="text-xs text-gray-500">{t('localModels.logs.empty')}</p>
          ) : (
            <pre className="text-xs font-mono whitespace-pre-wrap break-words leading-5">
              {text.split('\n').map((line, i) => (
                <span key={i} className={lineClass(line)}>{line}{'\n'}</span>
              ))}
            </pre>
          )}
        </div>
        {data?.path && (
          <div className="px-4 py-2 border-t border-gray-800 text-[11px] text-gray-500 flex items-center justify-between gap-3 flex-wrap">
            <span className="font-mono break-all">{data.path}</span>
            {data.truncated && <span>{t('localModels.logs.truncated', { count: LINES })}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
