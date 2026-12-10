/**
 * The frame of the Chat page's message box, for every box a message is
 * written in: the line (what goes before the text, the text, the buttons
 * after it) and, past a rule under it, a footer of three parts, the middle
 * one centred whatever the sides hold. The pieces inside take their look
 * from composerStyles.js.
 *
 * @param {object} props
 * @param {React.ReactNode} [props.status]       above the line, inside the frame: what the
 *                                               box is doing now (the microphone listening).
 * @param {React.ReactNode} [props.leading]      before the text (the attach button).
 * @param {React.ReactNode} props.children       the text area.
 * @param {React.ReactNode} [props.actions]      after the text (Send, Stop).
 * @param {React.ReactNode} [props.footerLeft]   the footer's left part (auto mode).
 * @param {React.ReactNode} [props.hint]         the footer's middle: how to type.
 * @param {string} [props.hintTitle]             the hint in full, on hover, when it is cut.
 * @param {React.ReactNode} [props.footerRight]  the footer's right part (the context meter).
 * @param {React.ReactNode} [props.alert]        in the footer's place: what went wrong, in
 *                                               full, where the box has no footer of its own.
 * @param {boolean} [props.highlight]            an amber frame (auto mode on).
 * @param {string} [props.testId]
 */
export default function ComposerBox({
  status = null, leading = null, children, actions = null, footerLeft = null, hint = null, hintTitle,
  footerRight = null, alert = null, highlight = false, testId = 'composer-box',
}) {
  return (
    <div
      data-testid={testId}
      className={`border rounded-2xl bg-white shadow-lg transition-all ${highlight ? 'border-amber-400' : 'border-gray-400'}`}
    >
      {status}
      {/* On a phone the row hugs the edges (attach and send close to them)
          and the typing hint is left out: it has no room beside the rest. */}
      <div className="flex items-center gap-2 px-2 py-2.5 sm:gap-3 sm:px-4 sm:py-3">
        {leading}
        {children}
        {actions}
      </div>
      {alert && (
        <p className="border-t border-gray-100 px-3 py-1.5 text-center text-xs text-amber-700" role="alert"
          data-testid="composer-alert">{alert}</p>
      )}
      {(footerLeft || hint || footerRight) && (
        <div className={`grid grid-cols-[1fr_minmax(0,max-content)_1fr] items-center gap-3 border-t border-gray-100 px-3 py-1.5 text-xs ${
          footerLeft || footerRight ? '' : 'max-sm:hidden'}`}>
          <div className="flex min-w-0 justify-start">{footerLeft}</div>
          <p className="min-w-0 truncate text-center text-[11px] text-gray-400 max-sm:hidden" title={hintTitle}>{hint}</p>
          {/* Its own column, so it stays at the right when the hint is left out. */}
          <div className="col-start-3 flex min-w-0 justify-end">{footerRight}</div>
        </div>
      )}
    </div>
  );
}
