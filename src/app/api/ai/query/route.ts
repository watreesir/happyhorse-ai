import { respData, respErr } from '@/shared/lib/resp';
import { findAITaskById } from '@/shared/models/ai_task';
import {
  canGuestAccessTask,
  claimGuestVideoTasksForUser,
  getGuestTrialTokenFromRequest,
  isGuestTrialSystemUserId,
} from '@/shared/models/guest_trial';
import { getUserInfo } from '@/shared/models/user';
import { syncAITaskWithProvider } from '@/shared/services/ai-task-sync';

export async function POST(req: Request) {
  try {
    const { taskId } = await req.json();
    if (!taskId) {
      return respErr('invalid params');
    }

    const user = await getUserInfo();
    const guestToken = getGuestTrialTokenFromRequest(req);
    if (!user && !guestToken) {
      return respErr('no auth, please sign in');
    }

    let task = await findAITaskById(taskId);
    if (!task || !task.taskId) {
      return respErr('task not found');
    }

    if (user) {
      if (task.userId !== user.id) {
        if (guestToken && isGuestTrialSystemUserId(task.userId)) {
          await claimGuestVideoTasksForUser({
            token: guestToken,
            userId: user.id,
            taskId: task.id,
          });
          task = await findAITaskById(taskId);
        }

        if (!task || task.userId !== user.id) {
          return respErr('no permission');
        }
      }
    } else {
      const hasAccess = await canGuestAccessTask({
        token: guestToken,
        taskId: task.id,
      });
      if (!hasAccess) {
        return respErr('no permission');
      }
    }

    const persistedTask = await syncAITaskWithProvider(task);
    return respData(persistedTask);
  } catch (e: any) {
    console.log('ai query failed', e);
    return respErr(e.message);
  }
}
