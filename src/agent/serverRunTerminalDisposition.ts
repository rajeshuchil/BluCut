// Terminal disposition of a server run: what happens to the edits a run
// recorded once it completes, asks a question, fails or is cancelled.
// Split out of serverRunProposalLifecycle.ts (500-line source limit).
import {
  commitPersistentOperations,
  createPendingProposal,
  discardUnexposedProposal,
  exposePendingProposal,
  finalizeRunSession,
  landProposedOperations,
  type AgentTurn,
} from './useAgentRun';
import { settleServerRun } from './serverRunSettleClient';
import type { ServerRunTerminal, ServerRunTerminalResolution } from './serverRunProtocol';

async function finalizeCompletedTurn(
  turn: AgentTurn,
  input: ServerRunTerminal,
): Promise<ServerRunTerminalResolution> {
  let committed: boolean;
  try {
    committed = await commitPersistentOperations(turn);
  } catch (error) {
    const summary = error instanceof Error ? error.message : String(error);
    turn.state.setMessages((messages) => [
      ...messages,
      { role: 'error', text: `Agent 已停止，但素材池改动提交失败：${summary}` },
    ]);
    await settleServerRun(turn.projectId, input.runId, {
      status: 'failed',
      summary,
    });
    return 'finalized';
  }
  if (!committed) {
    await settleServerRun(turn.projectId, input.runId, {
      status: 'failed',
      summary: 'server run persistent operations failed',
    });
    return 'finalized';
  }
  turn.persistentOps = [];
  turn.persistentBeforeDoc = null;
  if (turn.liveEdits && turn.ops.length) await landProposedOperations(turn);
  finalizeRunSession(turn);
  if (!turn.ops.length) {
    // A run may legitimately end with no proposed edits (pure reads, or only
    // pool imports committed above). toolCallCount counts only tools that
    // contributed proposal operations, so a non-zero count here means their
    // ops failed to survive to settle time — surface it instead of showing
    // the model's success reply while the timeline stays empty.
    if (turn.toolCallCount > 0) {
      // Mutating tools executed successfully, but no proposal operations
      // survived to settle time. Settling "completed" here would show the
      // model's success reply while the timeline stays empty — surface it.
      turn.state.setMessages((messages) => [
        ...messages,
        {
          role: 'error',
          text: 'Agent 已完成运行，但本次编辑未被记录为可应用的操作（提案为空），时间线未改动。请重试，或打开运行检查器查看详情。',
        },
      ]);
      await settleServerRun(turn.projectId, input.runId, {
        status: 'failed',
        summary: 'server run completed with no recorded proposal operations',
      });
      return 'finalized';
    }
    await settleServerRun(turn.projectId, input.runId, {
      status: 'completed',
      summary: input.assistantText || 'server run completed',
    });
    return 'finalized';
  }
  let proposal;
  try {
    proposal = await createPendingProposal(turn, undefined, false);
  } catch (error) {
    const summary = error instanceof Error ? error.message : String(error);
    turn.state.setMessages((messages) => [
      ...messages,
      { role: 'error', text: `Agent 已停止，但提案生成失败，编辑未应用：${summary}` },
    ]);
    await settleServerRun(turn.projectId, input.runId, {
      status: 'failed',
      summary,
    });
    return 'finalized';
  }
  if (!proposal) {
    await settleServerRun(turn.projectId, input.runId, {
      status: 'aborted',
      summary: 'server run proposal was not exposed',
    });
    return 'finalized';
  }
  return {
    disposition: 'waiting_approval',
    afterModelCommit: () => exposePendingProposal(turn, proposal),
    onAbandon: () => discardUnexposedProposal(turn.projectId, proposal),
  };
}

/**
 * A failed run (provider error, retry budget spent) still owns the edits its
 * tools recorded; only a user cancel or an ask-only run drops them.
 */
export function keepsFailedRunEdits(
  status: ServerRunTerminal['status'],
  recordedOps: number,
  askOnly: boolean,
): boolean {
  return status === 'failed' && recordedOps > 0 && !askOnly;
}

export async function resolveTerminalDisposition(
  turn: AgentTurn,
  input: ServerRunTerminal,
): Promise<ServerRunTerminalResolution> {
  if (turn.completionStatus === 'waiting_approval') {
    await settleServerRun(turn.projectId, input.runId, {
      status: 'waiting_approval',
      summary: 'server run proposal awaiting approval',
    });
    return 'waiting_approval';
  }
  // A run that ends with a follow-up question still owns its recorded edits:
  // dropping them here settled "completed" while the model reported success
  // and the timeline stayed empty. Only question-only runs settle directly;
  // runs with recorded work go through the same proposal path as completed.
  const hasPendingWork = turn.ops.length > 0 || turn.persistentOps.length > 0;
  if (input.status === 'awaiting_user' && !hasPendingWork) {
    turn.completionStatus = 'awaiting_user';
    await settleServerRun(turn.projectId, input.runId, {
      status: 'completed',
      summary: input.assistantText || 'server run awaiting user input',
    });
    return 'finalized';
  }
  if (keepsFailedRunEdits(input.status, turn.ops.length, turn.askOnly)) {
    // The provider failed mid-run (e.g. 429 after the retry budget). Edits
    // that tools already recorded are valid on their own: hand them to the
    // normal proposal path for review instead of discarding them with the
    // draft. A user cancel still discards, as before.
    const count = turn.ops.length;
    turn.state.setMessages((messages) => [
      ...messages,
      {
        role: 'note',
        text: `The agent stopped early, but ${count} completed edit operation${count === 1 ? '' : 's'} `
          + 'from this run were kept. Review them below; send a new message to continue from there.',
      },
    ]);
    return finalizeCompletedTurn(turn, input);
  }
  if (input.status !== 'completed' && input.status !== 'awaiting_user') {
    turn.completionStatus = input.status === 'cancelled' ? 'aborted' : 'failed';
    await settleServerRun(turn.projectId, input.runId, {
      status: turn.completionStatus,
      summary: input.assistantText || turn.completionStatus,
    });
    return 'finalized';
  }
  return finalizeCompletedTurn(turn, input);
}
