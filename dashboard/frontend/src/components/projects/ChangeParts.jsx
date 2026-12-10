/**
 * The marks a changed file carries wherever it is listed (the Files tab's
 * Changes view, the Repository tab's card, the commit window, a file's own
 * window): the letter a source control view marks the change with, the
 * lines added and removed, and its name as a list of one repository shows it.
 */
import { useI18n } from '../../i18n';
import { pathInRepository } from './changePaths';

// The letter of each kind of change, and its colour.
const MARKS = {
  modified: { letter: 'M', className: 'text-amber-600' },
  added: { letter: 'A', className: 'text-emerald-600' },
  untracked: { letter: 'U', className: 'text-emerald-600' },
  deleted: { letter: 'D', className: 'text-red-600' },
  renamed: { letter: 'R', className: 'text-sky-600' },
  conflicted: { letter: '!', className: 'text-red-600' },
};

/** The letter of a change, named in full on hover. */
export function ChangeMark({ status, className = '' }) {
  const { t } = useI18n();
  const mark = MARKS[status] || MARKS.modified;
  return (
    <span className={`shrink-0 text-center font-mono text-xs font-bold ${mark.className} ${className}`}
      title={t(`projectDetails.changes.status.${status}`)}>
      {mark.letter}
    </span>
  );
}

/**
 * A file's name with its folder after it, both inside its repository: the
 * repository's own folder is not part of every row. A deleted file is
 * struck through.
 */
export function ChangeName({ file }) {
  const inner = pathInRepository(file);
  const slash = inner.lastIndexOf('/');
  return (
    <span className="min-w-0 flex-1 truncate">
      <span className={file.status === 'deleted' ? 'line-through decoration-gray-400' : ''}>{inner.slice(slash + 1)}</span>
      {slash >= 0 && <span className="ml-1.5 text-xs text-gray-400">{inner.slice(0, slash)}</span>}
    </span>
  );
}

/** Lines added and removed, as a source control view counts them. */
export function ChangeLines({ file }) {
  const { t } = useI18n();
  if (file.binary) return <span className="text-[11px] text-gray-400">{t('projectDetails.changes.binaryShort')}</span>;
  return (
    <span className="shrink-0 font-mono text-[11px] tabular-nums">
      {file.additions > 0 && <span className="text-emerald-600">+{file.additions}</span>}
      {file.additions > 0 && file.deletions > 0 && ' '}
      {file.deletions > 0 && <span className="text-red-600">−{file.deletions}</span>}
    </span>
  );
}
