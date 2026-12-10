/**
 * An artifact opened whole over the page: a file or a snippet from the
 * Artifacts column's feed (panels.jsx), where a long one shows only its
 * start. Rendered into <body> so the column's overflow never clips it.
 * Escape, a click outside and the X close it.
 */
import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { useI18n } from '../../i18n';

export default function ArtifactModal({ label, onClose, children }) {
  const { t } = useI18n();
  useEffect(() => {
    // An Escape the editor inside used (its search, a completion) is not ours.
    const onKey = (e) => { if (e.key === 'Escape' && !e.defaultPrevented) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-6 max-sm:items-end max-sm:p-0 max-sm:pt-[calc(env(safe-area-inset-top)+2rem)]"
      // React events cross the portal into the column that opened it: stop them here.
      onClick={(e) => { e.stopPropagation(); onClose(); }}
      onKeyDown={(e) => e.stopPropagation()}
      role="dialog"
      aria-modal="true"
      aria-label={label}
      data-testid="artifact-modal"
    >
      {/* On the backdrop, clear of the item's own line of buttons; a phone's
          sheet leaves a strip of the backdrop over itself for it. */}
      <button type="button" onClick={onClose} aria-label={t('common.close')} title={t('common.close')}
        data-testid="artifact-modal-close"
        className="absolute right-1 top-1 rounded-full p-1 text-white/90 hover:bg-white/20 hover:text-white max-sm:top-[calc(env(safe-area-inset-top)+0.25rem)]">
        <X className="h-4 w-4" />
      </button>
      <div
        className="flex h-full max-h-[92vh] w-full max-w-6xl overflow-hidden rounded-xl bg-white shadow-xl max-sm:max-h-none max-sm:rounded-b-none"
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
