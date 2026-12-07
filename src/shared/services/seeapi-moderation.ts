import {
  PROMPT_MODERATION_DENIED_MESSAGE,
  PROMPT_MODERATION_UNAVAILABLE_MESSAGE,
  PromptModerationError,
} from '@/shared/services/creem-moderation';

// Content checks through SeeAPI, the same models the GeFeiSites engine uses for its AI tools:
// - text: model text-nsfw-filter, endpoint text-moderation, input { text }
// - image: model nsfw-filter-2 (NSFW Filter 2.0), endpoint image-moderation,
//   input { image_url, threshold, strict_special_care }
// Both are SeeAPI inferences: POST /v1/inferences, then GET /v1/inferences/{id} until a terminal status.
// The result is { flagged, categories: { nsfw: [...], special_care: [...] } }; special_care covers minors.
// Image limits per SeeAPI: PNG or JPEG, up to 16 MiB, 280 to 8192 pixels per side.
//
// Every check fails closed: a missing key, a timeout, an upstream failure or an unexpected answer blocks.
// Errors are PromptModerationError, so the existing API responses and frontend toasts handle them.

const DEFAULT_BASE = 'https://api.seeapi.com';
const TERMINAL_FAILURES = new Set([
  'failed',
  'canceled',
  'cancelled',
  'refunded',
  'expired',
]);
const TEXT_BUDGET_MS = 10_000;
const IMAGE_BUDGET_MS = 20_000;
const REQUEST_TIMEOUT_MS = 8_000;
const MAX_TEXT_LENGTH = 8_000;

export const IMAGE_MODERATION_DENIED_MESSAGE =
  'Sorry, this image did not pass the content safety check. Please use another image.';

type Inference = {
  id?: unknown;
  status?: unknown;
  result?: { data?: unknown } | null;
  error?: { code?: unknown } | null;
};

function apiKey() {
  return process.env.SEEAPI_KEY?.trim() || '';
}

function threshold() {
  // Lower is stricter. SeeAPI accepts 0.01 to 0.99 and defaults to 0.5; this site defaults to 0.3.
  const raw = process.env.SEEAPI_MODERATION_THRESHOLD?.trim() || '0.3';
  const value = Number(raw);
  return /^0\.\d{1,2}$/.test(raw) && value >= 0.01 && value <= 0.99 ? value : 0;
}

export function isSeeApiModerationReady() {
  return Boolean(apiKey()) && threshold() > 0;
}

function unavailable(
  reason: string,
  detail: Record<string, unknown> = {}
): never {
  console.warn('[seeapi-moderation] unavailable', { reason, ...detail });
  throw new PromptModerationError({
    code: 'PROMPT_MODERATION_UNAVAILABLE',
    message: PROMPT_MODERATION_UNAVAILABLE_MESSAGE,
    status: 503,
  });
}

function blocked(kind: 'text' | 'image', categories: string[]): never {
  console.warn('[seeapi-moderation] blocked', { kind, categories });
  throw new PromptModerationError({
    code: 'PROMPT_MODERATION_DENIED',
    message:
      kind === 'image'
        ? IMAGE_MODERATION_DENIED_MESSAGE
        : PROMPT_MODERATION_DENIED_MESSAGE,
    status: 400,
  });
}

async function call(method: string, path: string, payload?: unknown) {
  const base = (process.env.SEEAPI_BASE?.trim() || DEFAULT_BASE)
    .replace(/\/+$/, '')
    .replace(/\/v1$/, '');
  let response: Response;
  try {
    response = await fetch(base + path, {
      method,
      redirect: 'manual',
      cache: 'no-store',
      headers: {
        Authorization: `Bearer ${apiKey()}`,
        'Content-Type': 'application/json',
      },
      body: payload === undefined ? undefined : JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    unavailable('transport', {
      name: error instanceof Error ? error.name : 'UnknownError',
    });
  }
  if (!response.ok) unavailable('http', { status: response.status });
  try {
    const data = (await response.json()) as Record<string, unknown>;
    return ((data?.inference ?? data) || {}) as Inference;
  } catch {
    unavailable('invalid_json', { status: response.status });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function inference(
  kind: 'text' | 'image',
  model: string,
  endpoint: string,
  input: Record<string, unknown>,
  budgetMs: number
) {
  if (!isSeeApiModerationReady()) unavailable('not_configured');
  const started = Date.now();
  let task = await call('POST', '/v1/inferences', {
    model,
    endpoint,
    provider: 'seeapi',
    input,
  });
  const id = task.id;
  for (let attempt = 0; ; attempt++) {
    const status = String(task.status ?? '');
    if (status === 'succeeded') return verdict(kind, task.result?.data);
    if (TERMINAL_FAILURES.has(status)) {
      unavailable('task_failed', {
        model,
        status,
        code:
          typeof task.error?.code === 'string' ? task.error.code : undefined,
      });
    }
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,150}$/.test(id)) {
      unavailable('bad_task_id', { model });
    }
    if (Date.now() - started > budgetMs) unavailable('timeout', { model });
    await sleep(Math.min(400 * 2 ** attempt, 2000));
    task = await call('GET', `/v1/inferences/${id}`);
  }
}

function verdict(kind: 'text' | 'image', data: unknown) {
  if (
    !data ||
    typeof data !== 'object' ||
    typeof (data as { flagged?: unknown }).flagged !== 'boolean'
  ) {
    unavailable('bad_result');
  }
  const { flagged, categories } = data as {
    flagged: boolean;
    categories?: unknown;
  };
  // Strict: any reported label blocks, even when flagged is false.
  const labels =
    categories && typeof categories === 'object'
      ? Object.entries(categories as Record<string, unknown>)
          .filter(([, value]) =>
            Array.isArray(value) ? value.length > 0 : Boolean(value)
          )
          .map(([key]) => key)
      : [];
  if (flagged || labels.length > 0) blocked(kind, labels);
}

export async function moderateTextWithSeeApi(text: string) {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return;
  // Long inputs are checked in chunks so nothing past the limit slips through.
  for (let i = 0; i < normalized.length; i += MAX_TEXT_LENGTH) {
    await inference(
      'text',
      'text-nsfw-filter',
      'text-moderation',
      { text: normalized.slice(i, i + MAX_TEXT_LENGTH) },
      TEXT_BUDGET_MS
    );
  }
}

export async function moderateImageWithSeeApi(imageUrl: string) {
  let url: URL;
  try {
    url = new URL(imageUrl);
  } catch {
    unavailable('bad_image_url');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    unavailable('bad_image_url');
  }
  await inference(
    'image',
    'nsfw-filter-2',
    'image-moderation',
    {
      image_url: url.toString(),
      threshold: threshold(),
      strict_special_care: true,
    },
    IMAGE_BUDGET_MS
  );
}

export async function moderateImagesWithSeeApi(imageUrls: string[]) {
  const unique = Array.from(new Set(imageUrls));
  // allSettled so every check finishes; a block wins over an outage in the reported error.
  const results = await Promise.allSettled(
    unique.map((url) => moderateImageWithSeeApi(url))
  );
  const failures = results
    .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    .map((r) => r.reason);
  if (failures.length === 0) return;
  const denied = failures.find(
    (e) =>
      e instanceof PromptModerationError &&
      e.code === 'PROMPT_MODERATION_DENIED'
  );
  throw denied ?? failures[0];
}

// Option keys whose values are images the provider will read. Video and audio inputs are not
// covered: nsfw-filter-2 only reads still images.
const IMAGE_KEY = /(image|frame|photo|picture|thumbnail|cover)/i;
const NON_IMAGE_KEY = /(video|audio|voice|clip|music|song)/i;

function looksLikeUrl(value: string) {
  return /^(https?:)?\/\//i.test(value.trim()) || /^data:image\//i.test(value);
}

export function collectAIGenerationImageUrls(options: unknown) {
  const urls: string[] = [];
  const walk = (value: unknown, imageContext: boolean) => {
    if (typeof value === 'string') {
      if (imageContext && looksLikeUrl(value)) urls.push(value.trim());
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, imageContext));
      return;
    }
    if (value && typeof value === 'object') {
      Object.entries(value as Record<string, unknown>).forEach(([key, v]) => {
        const isImage = IMAGE_KEY.test(key) && !NON_IMAGE_KEY.test(key);
        const isOther = NON_IMAGE_KEY.test(key);
        walk(v, isOther ? false : imageContext || isImage);
      });
    }
  };
  walk(options, false);
  return Array.from(new Set(urls));
}

export function collectAITaskOutputImageUrls(taskInfo: unknown) {
  if (!taskInfo || typeof taskInfo !== 'object') return [];
  const images = (taskInfo as { images?: unknown }).images;
  if (!Array.isArray(images)) return [];
  return images
    .map((image) =>
      image && typeof image === 'object'
        ? (image as { imageUrl?: unknown }).imageUrl
        : null
    )
    .filter((url): url is string => typeof url === 'string' && !!url.trim());
}

export function collectAITaskOutputModerationUrls(taskInfo: unknown) {
  const urls = collectAITaskOutputImageUrls(taskInfo);
  if (taskInfo && typeof taskInfo === 'object') {
    const videos = (taskInfo as { videos?: unknown }).videos;
    if (Array.isArray(videos)) {
      videos.forEach((video) => {
        const thumbnail =
          video && typeof video === 'object'
            ? (video as { thumbnailUrl?: unknown }).thumbnailUrl
            : null;
        if (typeof thumbnail === 'string' && thumbnail.trim()) {
          urls.push(thumbnail);
        }
      });
    }
  }
  return Array.from(new Set(urls));
}

export type OutputModerationOutcome<T> =
  | { kind: 'pass'; result: T }
  | { kind: 'blocked'; result: T }
  | { kind: 'keep' };

// Checks a provider result the first time a task turns successful. Generated images (and video
// thumbnails, when the provider returns them) must pass before the result is saved and shown.
// A blocked result becomes a failed task without its media. A check that could not run leaves the
// task as it was, so the next poll or callback tries again. A task once blocked stays blocked.
export async function moderateAITaskOutput<
  T extends { taskStatus: string; taskInfo?: unknown; taskResult?: unknown },
>({
  previousStatus,
  previousTaskInfo,
  result,
  successStatus,
  failedStatus,
}: {
  previousStatus: string;
  previousTaskInfo: string | null;
  result: T;
  successStatus: string;
  failedStatus: string;
}): Promise<OutputModerationOutcome<T>> {
  if (previousTaskInfo && previousTaskInfo.includes('"content_blocked"')) {
    return { kind: 'keep' };
  }
  if (result.taskStatus !== successStatus || previousStatus === successStatus) {
    return { kind: 'pass', result };
  }
  const urls = collectAITaskOutputModerationUrls(result.taskInfo);
  if (urls.length === 0) return { kind: 'pass', result };
  try {
    await moderateImagesWithSeeApi(urls);
    return { kind: 'pass', result };
  } catch (error) {
    if (
      error instanceof PromptModerationError &&
      error.code === 'PROMPT_MODERATION_DENIED'
    ) {
      return {
        kind: 'blocked',
        result: {
          ...result,
          taskStatus: failedStatus,
          taskInfo: {
            status: 'content_blocked',
            errorCode: 'PROMPT_MODERATION_DENIED',
            errorMessage:
              'The generated result did not pass the content safety check.',
          },
          taskResult: null,
        } as T,
      };
    }
    return { kind: 'keep' };
  }
}
