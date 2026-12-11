import { respData, respErr } from '@/shared/lib/resp';
import { findAITaskByProviderTaskId } from '@/shared/models/ai_task';
import { syncAITaskDetailed } from '@/shared/services/ai-task-sync';

function extractTaskIdFromPayload(payload: any): string | null {
  if (!payload || typeof payload !== 'object') {
    return null;
  }

  const direct =
    payload.taskId || payload.task_id || payload.id || payload.request_id;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }

  const data = payload.data;
  if (data && typeof data === 'object') {
    const nested = data.taskId || data.task_id || data.id || data.request_id;
    if (typeof nested === 'string' && nested.trim()) {
      return nested.trim();
    }
  }

  return null;
}

async function readPayload(req: Request): Promise<any> {
  const contentType = req.headers.get('content-type') || '';

  if (contentType.includes('application/json')) {
    return req.json();
  }

  const text = await req.text();
  if (!text) {
    return {};
  }

  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ provider: string }> }
) {
  try {
    const { provider } = await params;
    if (!provider) {
      return respErr('provider is required');
    }

    const payload = await readPayload(req);
    const taskIdFromPayload = extractTaskIdFromPayload(payload);

    if (!taskIdFromPayload) {
      return respData({
        accepted: true,
        provider,
        ignored: true,
        reason: 'taskId missing',
      });
    }

    const task = await findAITaskByProviderTaskId({
      providerTaskId: taskIdFromPayload,
      provider,
    });
    if (!task || !task.taskId) {
      return respData({
        accepted: true,
        provider,
        ignored: true,
        reason: 'task not found',
      });
    }

    // Same path as the page poll and the background sync: compare-and-set
    // on the status we read, and a failed (refunded) task stays failed.
    const { task: persistedTask } = await syncAITaskDetailed(task);

    return respData({
      accepted: true,
      provider,
      id: persistedTask.id,
      status: persistedTask.status,
    });
  } catch (error: any) {
    console.log('ai notify failed:', error);
    return respErr(error?.message || 'ai notify failed');
  }
}
