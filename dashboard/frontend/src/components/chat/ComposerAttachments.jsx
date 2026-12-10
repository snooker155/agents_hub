/**
 * What a message box carries besides its text, shared by every box a message
 * is written in (the Chat page, a flow's chat, an instance): the plus button
 * with its menu (a file from the computer, a file of the workspace, a hub
 * record, and on a phone the chat's settings), what is attached so far above
 * the box, and the two pickers. The state lives with the box
 * (chat/useChatComposerInput.js does the work).
 */
import { useRef, useState } from 'react';
import { Check, CheckCircle, ChevronLeft, ChevronRight, FolderOpen, LayoutGrid, Loader, Plus, Upload, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useI18n } from '../../i18n';
import ContextEntityPicker from '../ContextEntityPicker';
import WorkspaceFilePicker from '../files/WorkspaceFilePicker';
import { COMPOSER_ATTACH_CLS } from './composerStyles';

/**
 * The plus at the start of the line and the menu it opens above it: what can
 * be added to the message and, under that, the box's settings.
 *
 * On a phone the box has no footer and the page's bar room for one name, so
 * the plus is where the chat's settings are as well as what attaches.
 * `choices` are switches between a few things (whether an agent, a flow or
 * a team answers): `{ id, label, value, options: [{ id, icon, label,
 * title }], onPick }`, each a row of buttons across the menu, the one in
 * force pressed, that stays open when another is picked; `label` names it
 * for a screen reader only.
 * `pickers` are what the chat is pointed at and how it is shown (which one
 * answers, the project, the view):
 * `{ id, icon, label, value, options: [{ id, icon, name, subtitle }],
 * current, onPick }`, or `render(done)` in place of `options` for a list of
 * its own making (the agents, with their search, kinds and recent ones),
 * each a row that names the choice in full
 * (a long name wraps) and opens its list in the menu's place, with a field
 * to narrow a long one down. `settings` are the switches the box has no
 * room for beside it (the Chat page's auto mode and whatever joins it):
 * `{ id, icon, label, on, disabled, hint, onToggle }`, each a row with a
 * switch that stays open when flipped. `info` is a reading shown with them
 * (how full the model's context is), and `mark` (`'warn'` or `'high'`) puts
 * a dot on the button itself, so a reading that needs attention is noticed
 * with the menu closed. `disabled` closes what attaches; the button itself
 * stays usable while there is a setting or a reading to reach.
 * `disabledNote` says why it is closed, written over the sheet's attach
 * buttons (there is no flow or team to send to).
 *
 * `spanBox`: the menu is a sheet up from the foot of the screen (a phone),
 * rising from there as it opens, and not a column over the button: as wide as the screen and lying over
 * the message box. It is measured from the box, which has to be the nearest
 * positioned element above the button, and let out past it by the margin
 * the box keeps from the screen's edges (0.75rem), so it has no sides of
 * its own, only a thick rule of the brand's colour above, where it ends
 * against the messages. The plus is under it, so the sheet has a heading
 * (Session) and a cross of its own across its top. What attaches is then
 * three buttons in a row across its top (a file, a file of the workspace, a
 * record of the hub) and not a list: the last opens the records' window,
 * where the kinds are picked (ContextEntityPicker), so the menu does not
 * list them a second time.
 */
export function AttachButton({
  open, onOpenChange, disabled = false, contextKinds = [], onFiles, onWorkspaceFiles, onKind, settings = [],
  info = null, mark = null, pickers = [], choices = [], spanBox = false, disabledNote = '',
}) {
  const { t } = useI18n();
  const more = settings.length > 0 || Boolean(info) || pickers.length > 0 || choices.length > 0;
  // The list of one picker, shown in the menu's place; the menu itself again
  // whenever it is opened anew, whoever closed it.
  const [picking, setPicking] = useState(null);
  const [query, setQuery] = useState('');
  // A list is as tall as the menu it took the place of, however few or many
  // it holds (a long one scrolls inside), so nothing jumps on the way in or
  // back: the menu's height as it was when the list was opened.
  const menuRef = useRef(null);
  const [heldHeight, setHeldHeight] = useState(null);
  // The sheet rises from the foot of the screen as it opens (`sheet-rise`,
  // index.css), and not again on the way back from one of its lists.
  const [beenPicking, setBeenPicking] = useState(false);
  const openPicker = (id) => {
    setBeenPicking(true);
    setHeldHeight(menuRef.current?.offsetHeight || null);
    setPicking(id);
    setQuery('');
  };
  const [seenOpen, setSeenOpen] = useState(open);
  if (seenOpen !== open) {
    setSeenOpen(open);
    if (!open) { setPicking(null); setQuery(''); setBeenPicking(false); }
  }
  const picker = pickers.find((pk) => pk.id === picking) || null;
  const needle = query.trim().toLowerCase();
  const closePicker = () => { setPicking(null); setQuery(''); };
  const shown = picker && !picker.render ? picker.options.filter((o) => !needle
    || `${o.name || ''} ${o.id || ''}`.toLowerCase().includes(needle)) : [];
  const item = 'w-full flex items-center gap-2 px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed';
  const heading = 'px-3 pt-2 pb-1 text-[10px] uppercase tracking-wide text-gray-400 border-t border-gray-100 mt-1';
  // What the chat is pointed at: the kind of thing, and under it the one
  // picked, in full.
  const pickerRow = ({ id, icon: Icon, label, value }) => (
    <button key={id} type="button" onClick={() => openPicker(id)}
      aria-haspopup="menu" data-testid={`composer-pick-${id}`} className={item}>
      <Icon className="w-4 h-4 shrink-0 text-gray-400" />
      <span className="min-w-0 flex-1 text-left">
        <span className="block text-[11px] leading-snug text-gray-400">{label}</span>
        <span className="block break-words">{value}</span>
      </span>
      <ChevronRight className="w-4 h-4 shrink-0 text-gray-400" />
    </button>
  );
  // The sheet's own cross (a phone): the plus that opened it lies under it.
  const sheetClose = (
    <button type="button" onClick={() => onOpenChange(false)} data-testid="composer-add-dismiss"
      title={t('common.close')} aria-label={t('common.close')}
      className="shrink-0 m-1.5 w-8 h-8 flex items-center justify-center rounded-full text-gray-500 hover:bg-gray-100">
      {/* As tall as the heading's capitals, its foot on their line (the
          cross is the middle half of the icon's box). */}
      <X className="w-5 h-5" />
    </button>
  );
  // The rule above is forced, so the dark theme's repainting of borders by
  // their class names (theme.css) cannot take its colour.
  const panel = spanBox
    ? 'absolute -bottom-3 -left-3 -right-3 z-50 max-h-[75vh] overflow-y-auto bg-white border-t-2 !border-t-indigo-500 shadow-lg pb-2'
    : 'absolute bottom-10 left-0 z-50 w-60 max-h-80 overflow-y-auto bg-white border border-gray-200 rounded-xl shadow-lg py-1';
  return (
    <div className={`flex-shrink-0 ${spanBox ? '' : 'relative'}`}>
      {/* The dot is the button's own, wherever the menu is measured from. */}
      <span className="relative block">
        <button
          type="button"
          onClick={() => onOpenChange(!open)}
          className={COMPOSER_ATTACH_CLS}
          title={t(more ? 'chat.addMenuTitle' : 'chat.attachMenuTitle')}
          aria-label={t(more ? 'chat.addMenuTitle' : 'chat.attachMenuTitle')}
          aria-expanded={open}
          data-testid="composer-add"
          disabled={disabled && !more}
        >
          {/* A cross while the menu is open: the same button closes it. */}
          {open ? <X className="w-4 h-4" data-testid="composer-add-close" /> : <Plus className="w-4 h-4" />}
        </button>
        {mark && (
          <span aria-hidden="true" data-testid="composer-add-mark"
            className={`pointer-events-none absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-white ${
              mark === 'high' ? 'bg-red-500' : 'bg-amber-500'}`} />
        )}
      </span>
      {open && (
        <>
          {/* Click-away layer: a menu anchored above the box has no other way
              to close without stealing focus. */}
          <div className="fixed inset-0 z-40" onClick={() => onOpenChange(false)} />
          {picker ? (
            <div className={`${panel} ${picker.render ? 'flex flex-col' : ''}`} data-testid="composer-add-picker"
              role="menu" aria-label={picker.label} style={heldHeight ? { height: heldHeight } : undefined}>
              <div className="flex items-center">
                <button type="button" onClick={() => { setPicking(null); setQuery(''); }}
                  className={`${item} font-medium`} data-testid="composer-add-back">
                  <ChevronLeft className="w-4 h-4 text-gray-400" />
                  {picker.label}
                </button>
                {spanBox && sheetClose}
              </div>
              {/* A list of the picker's own making fills what is left of the sheet. */}
              {picker.render && <div className="flex-1 min-h-[16rem]">{picker.render(closePicker)}</div>}
              {!picker.render && picker.options.length > 8 && (
                <div className="px-3 pb-1">
                  <input
                    type="search" value={query} onChange={(e) => setQuery(e.target.value)}
                    placeholder={t('common.search')} aria-label={t('common.search')}
                    className="w-full rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-sm text-gray-700 focus:outline-none focus:border-indigo-400"
                  />
                </div>
              )}
              {shown.map((o) => {
                const current = (picker.current || '') === (o.id || '');
                return (
                  <button key={o.id || 'none'} type="button" role="menuitemradio" aria-checked={current}
                    onClick={() => { picker.onPick(o.id); setPicking(null); setQuery(''); }} className={item}>
                    {o.icon && <o.icon className="w-4 h-4 shrink-0 text-gray-400" />}
                    <span className="min-w-0 flex-1 text-left">
                      <span className="block break-words">{o.name || o.id}</span>
                      {o.subtitle && <span className="block text-[11px] leading-snug text-gray-400">{o.subtitle}</span>}
                    </span>
                    {current && <Check className="w-4 h-4 shrink-0 text-indigo-600" />}
                  </button>
                );
              })}
              {!picker.render && shown.length === 0 && <p className="px-3 py-2 text-sm text-gray-400">{picker.emptyText || t('common.empty')}</p>}
            </div>
          ) : (
          <div ref={menuRef} className={`${panel}${spanBox && !beenPicking ? ' sheet-rise' : ''}`} data-testid="composer-add-menu">
            {spanBox && (
              // The sheet's heading: what all of it is about, this conversation.
              // In the middle of the sheet, whatever stands at its right.
              <div className="relative flex items-center justify-end">
                <h2 className="pointer-events-none absolute inset-x-0 text-center text-base font-semibold text-gray-800"
                  data-testid="composer-add-title">
                  {t('chat.composerSheetTitle')}
                </h2>
                {sheetClose}
              </div>
            )}
            {spanBox ? (
              <div className="relative flex gap-2 px-3 pb-1" data-testid="composer-add-attach">
                {[
                  { id: 'files', icon: Upload, label: t('chat.attachFiles'), run: onFiles },
                  { id: 'workspace', icon: FolderOpen, label: t('files.chat.fromWorkspace'), run: onWorkspaceFiles },
                  // The records' window opens on its first kind; the others are a tap away there.
                  ...(contextKinds.length > 0
                    ? [{ id: 'hub', icon: LayoutGrid, label: t('chat.attachFromHub'), run: () => onKind(contextKinds[0].kind) }]
                    : []),
                ].map(({ id, icon: Icon, label, run }) => (
                  // Closed, a button takes no press at all: a tap would otherwise
                  // paint it as pressed (the hover a touch leaves behind).
                  <button key={id} type="button" disabled={disabled} onClick={() => { onOpenChange(false); run(); }}
                    data-testid={`composer-attach-${id}`}
                    className="min-w-0 flex-1 flex flex-col items-center gap-1.5 rounded-xl border border-gray-200 px-2 py-2.5 text-center text-xs leading-tight text-gray-700 hover:bg-gray-50 disabled:opacity-40 disabled:pointer-events-none">
                    <Icon className="w-5 h-5 shrink-0 text-gray-400" />
                    <span className="break-words">{label}</span>
                  </button>
                ))}
                {disabled && disabledNote && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-3" role="status"
                    data-testid="composer-attach-note">
                    <span className="max-w-full rounded-full border border-gray-200 bg-white/95 px-4 py-2 text-center text-base font-semibold leading-snug text-amber-700 shadow">
                      {disabledNote}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <>
                <button type="button" disabled={disabled} onClick={() => { onOpenChange(false); onFiles(); }} className={item}>
                  <Upload className="w-4 h-4 text-gray-400" />
                  {t('chat.attachFiles')}
                </button>
                <button type="button" disabled={disabled} onClick={() => { onOpenChange(false); onWorkspaceFiles(); }} className={item}>
                  <FolderOpen className="w-4 h-4 text-gray-400" />
                  {t('files.chat.fromWorkspace')}
                </button>
              </>
            )}
            {/* The settings before the long list of hub records, so a switch is
                in sight without scrolling the menu. */}
            {/* The sheet is headed as a whole (Session), so what follows the
                attach buttons there is set off by a rule, not named again. */}
            {more && (spanBox
              ? <div className="mt-1 mb-1 border-t border-gray-100" data-testid="composer-add-rule" />
              : <div className={heading}>{t('chat.composerSettings')}</div>)}
            {choices.map(({ id, label, value, options, onPick }) => (
              <div key={id} className="px-3 py-1.5">
                <div className="flex overflow-hidden rounded-lg border border-gray-200" role="radiogroup"
                  aria-label={label} data-testid={`composer-choice-${id}`}>
                  {options.map((o, i) => (
                    <button key={o.id} type="button" role="radio" aria-checked={value === o.id} title={o.title}
                      onClick={() => onPick(o.id)}
                      className={`min-w-0 flex-1 flex items-center justify-center gap-1.5 px-2 py-1.5 text-sm transition-colors ${
                        i ? 'border-l border-gray-200' : ''} ${
                        value === o.id ? 'bg-indigo-50 text-indigo-700 font-medium' : 'text-gray-600 hover:bg-gray-50'}`}>
                      <o.icon className="w-4 h-4 shrink-0" />
                      <span className="truncate">{o.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            ))}
            {pickers.map(pickerRow)}
            {settings.map(({ id, icon: Icon, label, on, disabled: off, hint, onToggle }) => (
              <button
                key={id}
                type="button"
                role="switch"
                aria-checked={on}
                disabled={off}
                onClick={onToggle}
                data-testid={`composer-setting-${id}`}
                className={item}
              >
                <Icon className={`w-4 h-4 shrink-0 ${on ? 'text-amber-500' : 'text-gray-400'}`} />
                <span className="min-w-0 flex-1 text-left">
                  <span className="block truncate">{label}</span>
                  {hint && <span className="block text-[11px] leading-snug text-gray-400">{hint}</span>}
                </span>
                {/* The switch itself: a track and its knob. */}
                <span aria-hidden="true" className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${on ? 'bg-amber-400' : 'bg-gray-300'}`}>
                  <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-all ${on ? 'left-3.5' : 'left-0.5'}`} />
                </span>
              </button>
            ))}
            {info && <div className="px-3 py-2" data-testid="composer-add-info">{info}</div>}
            {!spanBox && contextKinds.length > 0 && <div className={heading}>{t('chat.attachFromHub')}</div>}
            {!spanBox && contextKinds.map((k) => (
              <button key={k.kind} type="button" disabled={disabled} onClick={() => { onOpenChange(false); onKind(k.kind); }} className={item}>
                <span aria-hidden="true">{k.icon}</span>
                {t(`chat.entityKind.${k.kind}`, { defaultValue: k.noun })}
              </button>
            ))}
          </div>
          )}
        </>
      )}
    </div>
  );
}

/** The hub records attached to the next message, as chips. */
export function PendingReferences({ references, onRemove, disabled = false }) {
  const { t } = useI18n();
  if (!references.length) return null;
  return (
    <div className="mb-2 flex flex-wrap items-center gap-1.5">
      {references.map((ref) => (
        <span
          key={`${ref.kind}:${ref.id}`}
          className="inline-flex items-center gap-1.5 max-w-full rounded-full border border-indigo-200
            bg-indigo-50 px-2 py-1 text-[11px] text-indigo-700"
          title={t(`chat.entityKind.${ref.kind}`, { defaultValue: ref.kind })}
        >
          <span aria-hidden="true">{ref.icon}</span>
          {ref.url ? (
            <Link to={ref.url} className="truncate max-w-[14rem] font-medium hover:underline">
              {ref.label || ref.id}
            </Link>
          ) : (
            <span className="truncate max-w-[14rem] font-medium">{ref.label || ref.id}</span>
          )}
          <button
            type="button"
            onClick={() => onRemove(ref.kind, ref.id)}
            className="text-indigo-400 hover:text-red-600 flex-shrink-0"
            title={t('chat.removeAttachment')}
            disabled={disabled}
          >
            <X className="w-3 h-3" />
          </button>
        </span>
      ))}
    </div>
  );
}

/**
 * The files attached to the next message: each with its size and whether it
 * is kept in the workspace (or already is one of its files).
 */
export function PendingAttachments({ attachments, workspace, onToggleStore, onRemove, disabled = false }) {
  const { t } = useI18n();
  if (!attachments.length) return null;
  return (
    <div className="mb-2 space-y-2">
      {attachments.map((att) => (
        <div key={att.id} className="flex items-center justify-between gap-3 px-3 py-2 rounded-lg border border-gray-200 bg-gray-50">
          <div className="min-w-0">
            <div className="text-xs text-gray-700 font-medium truncate">{att.filename}</div>
            <div className="text-[11px] text-gray-500">{t('chat.bytes', { count: att.size })}</div>
          </div>
          <div className="flex items-center gap-3">
            {att.file_id ? (
              <Link
                to={`/files?file=${encodeURIComponent(att.file_id)}`}
                className="flex items-center gap-1 text-xs text-emerald-700 hover:underline"
                data-testid="attachment-saved"
              >
                {att.from_workspace ? <FolderOpen className="w-3.5 h-3.5" /> : <CheckCircle className="w-3.5 h-3.5" />}
                {att.from_workspace ? t('files.chat.workspaceFile') : t('files.chat.saved')}
              </Link>
            ) : att.saving ? (
              <span className="flex items-center gap-1 text-xs text-gray-500">
                <Loader className="w-3.5 h-3.5 animate-spin" /> {t('files.chat.saving')}
              </span>
            ) : (
              <label className={`flex items-center gap-1.5 text-xs ${workspace ? 'text-gray-600' : 'text-gray-400'}`}>
                <input
                  type="checkbox"
                  checked={Boolean(att.store_to_workspace)}
                  onChange={(e) => onToggleStore(att.id, e.target.checked)}
                  disabled={!workspace || disabled}
                />
                {t('chat.storeInWorkspace')}
              </label>
            )}
            <button
              type="button"
              onClick={() => onRemove(att.id)}
              className="text-gray-400 hover:text-red-600"
              title={t('chat.removeAttachment')}
              disabled={disabled}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      ))}
      {!workspace && (
        <p className="text-[11px] text-amber-600">{t('chat.selectAWorkspaceIfYou')}</p>
      )}
    </div>
  );
}

/**
 * The two pickers the menu opens: workspace files, and hub records of one kind.
 * `onBack`: where a picker left without a pick goes (the cross, Cancel), when
 * that is not simply gone: back to the plus menu it was opened from, on a
 * phone, where the menu is a screen of its own on the way to the picker.
 */
export function AttachPickers({
  workspace, projectId = null, filePickerOpen, onCloseFilePicker, attachments, onAddWorkspaceFiles,
  pickerKind, onClosePicker, references, onAddReferences, onBack = null,
}) {
  return (
    <>
      {filePickerOpen && (
        <WorkspaceFilePicker
          workspace={workspace}
          excludeIds={attachments.map((a) => a.file_id).filter(Boolean)}
          uploadSource="chat"
          onPick={(records) => { onCloseFilePicker(); onAddWorkspaceFiles(records); }}
          onClose={() => { onCloseFilePicker(); onBack?.(); }}
        />
      )}
      {pickerKind && (
        <ContextEntityPicker
          initialKind={pickerKind}
          workspace={workspace}
          projectId={projectId}
          selected={references}
          onAdd={onAddReferences}
          onClose={onClosePicker}
          onCancel={onBack ? () => { onClosePicker(); onBack(); } : null}
        />
      )}
    </>
  );
}
