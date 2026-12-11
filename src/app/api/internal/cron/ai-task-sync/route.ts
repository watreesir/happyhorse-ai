import { respData } from '@/shared/lib/resp';
import {
  findIdleActiveAITasks,
  touchAITaskIfStatus,
} from '@/shared/models/ai_task';
import {
  failTimedOutAITask,
  isActiveAITaskStatus,
  isAwaitingOutputModeration,
  syncAITaskDetailed,
} from '@/shared/services/ai-task-sync';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

// Background sync for renders whose page was closed. Without it a task only
// moved forward while the user's browser kept polling /api/ai/query, so a
// closed tab left it "processing" forever: no result, no email, no refund.
const IDLE_MS = 2 * 60_000; // the open page polls every few seconds; leave those alone
const LOOKBACK_MS = 3 * 24 * 60 * 60_000;
const BATCH = 25;
const RUN_BUDGET_MS = 20_000; // vercel.json caps api functions at 30 s

function timeoutMs() {
  const minutes = Number.parseInt(
    process.env.AI_TASK_TIMEOUT_MINUTES || '',
    10
  );
  return (Number.isFinite(minutes) && minutes >= 30 ? minutes : 90) * 60_000;
}

function isAuthorized(request: Request) {
  const cronSecret = process.env.CRON_SECRET?.trim();
  if (!cronSecret) {
    return false;
  }
  return (
    (request.headers.get('authorization') || '') === `Bearer ${cronSecret}`
  );
}

export async function GET(request: Request) {
  if (!isAuthorized(request)) {
    return Response.json(
      { code: -1, message: 'unauthorized' },
      { status: 401 }
    );
  }

  const started = Date.now();
  const now = new Date(started);
  const tasks = await findIdleActiveAITasks({
    idleBefore: new Date(started - IDLE_MS),
    createdAfter: new Date(started - LOOKBACK_MS),
    limit: BATCH,
  });

  const counts = {
    scanned: tasks.length,
    finished: 0,
    timedOut: 0,
    running: 0,
    awaitingModeration: 0,
    errors: 0,
  };
  for (const task of tasks) {
    if (Date.now() - started > RUN_BUDGET_MS) break;
    let current = task;
    let awaitingModeration = false;
    try {
      const outcome = await syncAITaskDetailed(task);
      current = outcome.task;
      awaitingModeration = outcome.awaitingModeration;
    } catch (error: any) {
      counts.errors += 1;
      console.log('ai task sync failed', task.id, error?.message || error);
    }
    if (!isActiveAITaskStatus(current.status)) {
      counts.finished += 1;
      continue;
    }
    if (awaitingModeration || isAwaitingOutputModeration(current)) {
      // The render is done; only the output check is pending (provider
      // outage). Keep retrying it instead of failing and refunding the task.
      counts.awaitingModeration += 1;
      await touchAITaskIfStatus(task.id, current.status).catch(() => {});
      continue;
    }
    const age = now.getTime() - new Date(task.createdAt).getTime();
    if (age > timeoutMs()) {
      try {
        if (await failTimedOutAITask(current)) counts.timedOut += 1;
      } catch (error: any) {
        counts.errors += 1;
        console.log('ai task timeout failed', task.id, error?.message || error);
      }
      continue;
    }
    counts.running += 1;
    await touchAITaskIfStatus(task.id, current.status).catch(() => {});
  }

  if (
    counts.timedOut > 0 ||
    counts.errors > 3 ||
    counts.awaitingModeration > 0
  ) {
    console.warn('[ai-task-sync] attention', JSON.stringify(counts));
  }
  return respData(counts);
}
