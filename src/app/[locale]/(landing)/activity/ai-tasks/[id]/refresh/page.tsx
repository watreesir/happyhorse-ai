import { getTranslations } from 'next-intl/server';

import { redirect } from '@/core/i18n/navigation';
import { AITaskStatus } from '@/extensions/ai';
import { Empty } from '@/shared/blocks/common';
import { findAITaskById } from '@/shared/models/ai_task';
import { syncAITaskWithProvider } from '@/shared/services/ai-task-sync';

export default async function RefreshAITaskPage({
  params,
}: {
  params: Promise<{ locale: string; id: string }>;
}) {
  const { locale, id } = await params;
  const t = await getTranslations('activity.ai-tasks');

  const task = await findAITaskById(id);
  if (!task || !task.taskId || !task.provider || !task.status) {
    return <Empty message="Task not found" />;
  }

  // Same guarded path as the page poll, webhook and background sync:
  // compare-and-set on status, refund on failure, failed tasks stay final.
  if (
    [AITaskStatus.PENDING, AITaskStatus.PROCESSING].includes(
      task.status as AITaskStatus
    )
  ) {
    try {
      await syncAITaskWithProvider(task);
    } catch (error: any) {
      return <Empty message={error?.message || 'Refresh failed'} />;
    }
  }

  redirect({ href: `/activity/ai-tasks`, locale });
}
