import { AITaskStatus } from '@/extensions/ai/types';
import { respData, respErr } from '@/shared/lib/resp';
import {
  findAITaskById,
  UpdateAITask,
  updateAITaskById,
} from '@/shared/models/ai_task';
import {
  canGuestAccessTask,
  claimGuestVideoTasksForUser,
  getGuestTrialTokenFromRequest,
  isGuestTrialSystemUserId,
} from '@/shared/models/guest_trial';
import { getUserInfo } from '@/shared/models/user';
import { getAIService } from '@/shared/services/ai';
import { sendAITaskCompletionEmailIfNeeded } from '@/shared/services/ai-task-notify';
import { moderateAITaskOutput } from '@/shared/services/seeapi-moderation';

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

    const aiService = await getAIService();
    const aiProvider = aiService.getProvider(task.provider);
    if (!aiProvider) {
      return respErr('invalid ai provider');
    }

    const result = await aiProvider?.query?.({
      taskId: task.taskId,
      mediaType: task.mediaType,
      model: task.model,
    });

    if (!result?.taskStatus) {
      return respErr('query ai task failed');
    }

    const previousStatus = task.status;

    // update ai task
    // SeeAPI output check (fail closed) before a successful result is saved or shown.
    const outputModeration = await moderateAITaskOutput({
      previousStatus: task.status,
      previousTaskInfo: task.taskInfo,
      result,
      successStatus: AITaskStatus.SUCCESS,
      failedStatus: AITaskStatus.FAILED,
    });
    if (outputModeration.kind === 'keep') {
      return respData(task);
    }
    const moderatedResult = outputModeration.result;

    const updateAITask: UpdateAITask = {
      status: moderatedResult.taskStatus,
      taskInfo: moderatedResult.taskInfo
        ? JSON.stringify(moderatedResult.taskInfo)
        : null,
      taskResult: moderatedResult.taskResult
        ? JSON.stringify(moderatedResult.taskResult)
        : null,
      // A blocked result keeps its charge: the provider already ran it.
      creditId: outputModeration.kind === 'blocked' ? undefined : task.creditId,
    };

    const shouldPersist =
      updateAITask.status !== task.status ||
      updateAITask.taskInfo !== task.taskInfo ||
      updateAITask.taskResult !== task.taskResult;

    let persistedTask = task;
    if (shouldPersist) {
      const updatedTask = await updateAITaskById(task.id, updateAITask);
      if (updatedTask) {
        persistedTask = updatedTask;
      }
    }

    await sendAITaskCompletionEmailIfNeeded({
      previousStatus,
      task: persistedTask,
    });

    return respData(persistedTask);
  } catch (e: any) {
    console.log('ai query failed', e);
    return respErr(e.message);
  }
}
