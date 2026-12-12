import { describe, expect, it } from 'vitest';

import { generalReason, reasonText } from '../toolApprovalReason';
import ru from '../../i18n/locales/ru/toolApproval';

// Why a call was held: the two sentences the server has for any call are
// said in the reader's language, a reason about the call is shown as it came.

const t = (key, vars) => key.split('.').slice(1).reduce((node, part) => node[part], ru)
  .replace(/\{\{(\w+)\}\}/g, (_, name) => vars[name]);

describe('the reason a tool call was held', () => {
  it('recognises the tool policy\'s and the approval list\'s sentence', () => {
    expect(generalReason('The tool policy asks a person before `run_commands` runs.'))
      .toEqual({ kind: 'policy', tool: 'run_commands' });
    expect(generalReason('`git_publish` is on this workspace\'s approval list.'))
      .toEqual({ kind: 'approvalList', tool: 'git_publish' });
    expect(generalReason('Deletes the task and its 3 subtasks.')).toBeNull();
    expect(generalReason('')).toBeNull();
    expect(generalReason(undefined)).toBeNull();
  });

  it('says a general sentence in the reader\'s language and leaves any other as it came', () => {
    expect(reasonText('The tool policy asks a person before `run_commands` runs.', t))
      .toBe('Политика инструментов требует подтверждения человека перед вызовом `run_commands`.');
    expect(reasonText('`git_publish` is on this workspace\'s approval list.', t))
      .toBe('`git_publish` входит в список подтверждений этого пространства.');
    expect(reasonText('A hook asks before a push to main.', t)).toBe('A hook asks before a push to main.');
    expect(reasonText(null, t)).toBe('');
  });
});
