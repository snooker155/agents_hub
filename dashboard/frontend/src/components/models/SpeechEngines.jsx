import { useEffect, useRef, useState } from 'react';
import { Check, Download, Loader, RefreshCw } from 'lucide-react';
import { installRuntimeEngine } from '../../api/localModels';
import { ENGINES } from './speechPresets';
import { useI18n } from '../../i18n';
import { useToast, errorDetail } from '../toast';

/**
 * Which engines the runtime can run, with an Install button for a missing
 * one: llama.cpp's release build for chat models, a pip install into the
 * runtime's own Python for a speech engine; either is a job on the shared
 * list. `engines` is the runtime's { llama: bool, whisper: bool, ... }; a
 * runtime older than these sends none, and then this row is not shown.
 *
 * llama.cpp, once installed, shows its build and an Update button: the same
 * install job, which fetches the newest release build or ends at once when
 * this one is it. `llama` is the runtime's { version, updatable }; updatable
 * is false where an install would change nothing (the docker image's own
 * build, a pinned LLAMA_SERVER_BIN).
 */
export default function SpeechEngines({ engines, llama, jobs, onJobStarted }) {
  const { t } = useI18n();
  const toast = useToast();
  const [starting, setStarting] = useState('');

  // How a llama.cpp install that was seen running ended: said once, here,
  // since the row shows only the build it ends with.
  const seenRef = useRef(new Map());
  useEffect(() => {
    for (const job of jobs || []) {
      if (job.kind !== 'engine_install' || job.meta?.engine !== 'llama') continue;
      const was = seenRef.current.get(job.id);
      seenRef.current.set(job.id, job.status);
      if (was !== 'queued' && was !== 'running') continue;
      const { tag, previous, updated } = job.meta || {};
      if (job.status === 'error') toast.error(t('localModels.speech.updateFailed'), job.error || '');
      else if (job.status !== 'done' || !tag) continue;
      else if (!updated) toast.success(t('localModels.speech.upToDate', { version: tag }));
      else if (previous) toast.success(t('localModels.speech.updated', { version: tag, previous }), t('localModels.speech.updatedHint'));
      else toast.success(t('localModels.speech.installedVersion', { version: tag }));
    }
  }, [jobs, t, toast]);

  if (!engines) return null;

  const installing = (id) => (jobs || []).some((j) => j.kind === 'engine_install'
    && (j.meta?.engine === id) && (j.status === 'queued' || j.status === 'running'));

  const install = async (id, update = false) => {
    setStarting(id);
    try {
      await installRuntimeEngine(id);
      toast.success(t(update ? 'localModels.speech.updateStarted' : 'localModels.speech.installStarted',
        { engine: t(`localModels.speech.engines.${id}`) }));
      onJobStarted?.();
    } catch (e) {
      toast.error(t('localModels.speech.installFailed'), errorDetail(e));
    } finally {
      setStarting('');
    }
  };

  return (
    <div className="flex items-center gap-x-4 gap-y-1.5 flex-wrap text-xs mb-3 pb-3 border-b border-gray-50" data-testid="speech-engines">
      <span className="font-semibold text-gray-500 uppercase tracking-wide">{t('localModels.speech.enginesTitle')}</span>
      {ENGINES.filter(({ id }) => id in engines).map(({ id, kind }) => (
        <span key={id} className="flex items-center gap-1.5 text-gray-600">
          <span>{t(`localModels.speech.engines.${id}`)}</span>
          <span className="text-gray-400">({t(`localModels.speech.kinds.${kind}`)})</span>
          {id === 'llama' && engines[id] && llama?.version && (
            <span className="font-mono text-gray-400" data-testid="llama-version">{llama.version}</span>
          )}
          {installing(id) || starting === id ? (
            <Loader className="w-3.5 h-3.5 animate-spin text-indigo-500" />
          ) : engines[id] ? (
            <>
              <Check className="w-3.5 h-3.5 text-green-600" aria-label={t('localModels.speech.installed')} />
              {id === 'llama' && llama?.updatable && (
                <button
                  type="button"
                  onClick={() => install(id, true)}
                  title={t('localModels.speech.updateHint')}
                  data-testid="update-engine-llama"
                  className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-gray-200 text-gray-600 hover:bg-gray-100"
                >
                  <RefreshCw className="w-3 h-3" />
                  {t('localModels.speech.update')}
                </button>
              )}
            </>
          ) : (
            <button
              type="button"
              onClick={() => install(id)}
              data-testid={`install-engine-${id}`}
              className="flex items-center gap-1 px-1.5 py-0.5 rounded border border-gray-200 text-gray-600 hover:bg-gray-100"
            >
              <Download className="w-3 h-3" />
              {t('localModels.speech.install')}
            </button>
          )}
        </span>
      ))}
    </div>
  );
}
