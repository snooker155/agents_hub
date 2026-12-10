/**
 * The card a task shows while its agent waits for a yes on a tool call
 * (task/TaskPendingCards.jsx). Beside Approve and Deny it offers "approve and
 * stop asking", which approves this call and switches the task's auto mode
 * on, so a coding agent does not stop at every shell command.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ToolApprovalCard } from '../task/TaskPendingCards';

const task = {
  status: 'awaiting_approval',
  pending_approval: { tool: 'run_shell', input: { command: 'pytest -q' }, reason: 'The tool policy asks a person.' },
};

function show(props = {}) {
  const handleApprovalDecision = vi.fn();
  render(
    <ToolApprovalCard
      approvalNote=""
      approvalSubmitting={false}
      handleApprovalDecision={handleApprovalDecision}
      setApprovalNote={() => {}}
      task={task}
      {...props}
    />,
  );
  return handleApprovalDecision;
}

describe('ToolApprovalCard of a task', () => {
  it('shows a list of commands as the list one yes covers', () => {
    show({
      task: {
        status: 'awaiting_approval',
        pending_approval: {
          tool: 'run_commands',
          input: { commands: ['cd app && npm run build', 'cd app && npm test'], timeout: 300 },
        },
      },
    });
    const rows = screen.getByTestId('approval-commands').querySelectorAll('li');
    expect([...rows].map((row) => row.textContent)).toEqual(['cd app && npm run build', 'cd app && npm test']);
  });

  it('shows any other call as its arguments', () => {
    show();
    expect(screen.queryByTestId('approval-commands')).toBeNull();
    expect(screen.getByText(/pytest -q/)).toBeTruthy();
  });

  it('approves the call and asks for auto mode with one button', () => {
    const decide = show({ autoAllowed: true });
    fireEvent.click(screen.getByTestId('approve-and-stop-asking'));
    expect(decide).toHaveBeenCalledWith(true, { stopAsking: true });
  });

  it('has no such button where the workspace turned auto mode off', () => {
    show({ autoAllowed: false });
    expect(screen.queryByTestId('approve-and-stop-asking')).toBeNull();
    expect(screen.getByText(/pytest -q/)).toBeTruthy();
  });
});
