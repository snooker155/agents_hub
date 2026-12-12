/**
 * Why a tool call was held, as the pages that show a waiting call say it
 * (the task page's card, a chat turn's card, a task's note on a board).
 *
 * The server sends the reason as a sentence. A hook's, the classifier's and a
 * tool's own description of the call are about that call and are shown as
 * they came. The two sentences every call held by the tool policy or by the
 * approval list gets (agents/hooks.py, `_Gate` "always_ask") are the same for
 * any call: they are recognised here and said in the reader's language.
 */

const GENERAL = [
  ['policy', /^The tool policy asks a person before `(.+)` runs\.$/],
  ['approvalList', /^`(.+)` is on this workspace's approval list\.$/],
];

/** `{ kind, tool }` when `reason` is one of the general sentences, else null. */
export function generalReason(reason) {
  const text = String(reason || '').trim();
  for (const [kind, pattern] of GENERAL) {
    const found = text.match(pattern);
    if (found) return { kind, tool: found[1] };
  }
  return null;
}

/** The reason to show: a general sentence in the reader's language, any other as it came. */
export function reasonText(reason, t) {
  const general = generalReason(reason);
  if (general) return t(`toolApproval.reason.${general.kind}`, { tool: general.tool });
  return String(reason || '').trim();
}
