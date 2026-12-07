import { canAccessAdmin } from '@/core/rbac/permission';
import { md5 } from '@/shared/lib/hash';
import { respData, respErr } from '@/shared/lib/resp';
import { getUserInfo } from '@/shared/models/user';
import { isPromptModerationError } from '@/shared/services/creem-moderation';
import {
  isSeeApiModerationReady,
  moderateImageWithSeeApi,
} from '@/shared/services/seeapi-moderation';
import { getStorageService } from '@/shared/services/storage';

// SeeAPI image moderation reads PNG and JPEG up to 16 MiB, so only those are accepted.
const MAX_IMAGE_BYTES = 16 * 1024 * 1024;

function sniffImageType(body: Uint8Array) {
  if (
    body.length >= 3 &&
    body[0] === 0xff &&
    body[1] === 0xd8 &&
    body[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    body.length >= 8 &&
    body[0] === 0x89 &&
    body[1] === 0x50 &&
    body[2] === 0x4e &&
    body[3] === 0x47 &&
    body[4] === 0x0d &&
    body[5] === 0x0a &&
    body[6] === 0x1a &&
    body[7] === 0x0a
  ) {
    return 'image/png';
  }
  return '';
}

const extFromMime = (mimeType: string) => {
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
    'image/heic': 'heic',
    'image/heif': 'heif',
  };
  return map[mimeType] || '';
};

export async function POST(req: Request) {
  // Checks a stored image with SeeAPI (fail closed). A blocked image is deleted; an image that
  // could not be checked is deleted only when this request created it. Errors use HTTP 200 with
  // code -1, like the rest of this route, so the uploader shows the message.
  const moderateUpload = async (url: string, key: string, created: boolean) => {
    try {
      await moderateImageWithSeeApi(url);
      return null;
    } catch (error) {
      const denied =
        isPromptModerationError(error) &&
        error.code === 'PROMPT_MODERATION_DENIED';
      if (denied || created) {
        try {
          const storageService = await getStorageService();
          await storageService.deleteObject({ key });
        } catch (deleteError) {
          console.error(
            '[API] failed to delete unmoderated upload:',
            deleteError
          );
        }
      }
      if (isPromptModerationError(error)) {
        return respErr(error.message, {
          data: { errorCode: error.code },
        });
      }
      return respErr(
        'Safety check is temporarily unavailable. Please try again later.',
        {
          data: { errorCode: 'PROMPT_MODERATION_UNAVAILABLE' },
        }
      );
    }
  };

  try {
    const formData = await req.formData();
    const files = formData.getAll('files') as File[];

    console.log('[API] Received files:', files.length);
    files.forEach((file, i) => {
      console.log(`[API] File ${i}:`, {
        name: file.name,
        type: file.type,
        size: file.size,
      });
    });

    if (!files || files.length === 0) {
      return respErr('No files provided');
    }

    // Site admins upload logos and post images here; their uploads skip the visitor checks.
    const user = await getUserInfo();
    const isAdmin = user ? await canAccessAdmin(user.id) : false;

    if (!isAdmin && !isSeeApiModerationReady()) {
      console.warn('[API] upload refused: SeeAPI moderation is not configured');
      return respErr(
        'Safety check is temporarily unavailable. Please try again later.',
        { data: { errorCode: 'PROMPT_MODERATION_UNAVAILABLE' } }
      );
    }

    const storageService = await getStorageService();
    const uploadResults = [];

    for (const file of files) {
      // Validate file type
      if (!file.type.startsWith('image/')) {
        return respErr(`File ${file.name} is not an image`);
      }

      // Convert file to buffer
      const arrayBuffer = await file.arrayBuffer();
      const body = new Uint8Array(arrayBuffer);

      const sniffedType = sniffImageType(body);
      if (!isAdmin && !sniffedType) {
        return respErr(`File ${file.name} must be a JPEG or PNG image`);
      }
      if (!isAdmin && body.length > MAX_IMAGE_BYTES) {
        return respErr(`File ${file.name} is larger than 16 MB`);
      }
      const contentType = sniffedType || file.type;

      const digest = md5(body);
      const ext =
        extFromMime(contentType) || file.name.split('.').pop() || 'bin';
      const key = `${digest}.${ext}`;

      // If the same image already exists, reuse its URL to save storage space.
      // (Still depends on provider supporting signed HEAD + public url generation.)
      const exists = await storageService.exists({ key });
      if (exists) {
        const publicUrl = storageService.getPublicUrl({ key });
        if (publicUrl) {
          if (!isAdmin) {
            const rejected = await moderateUpload(publicUrl, key, false);
            if (rejected) return rejected;
          }
          uploadResults.push({
            url: publicUrl,
            key,
            filename: file.name,
            deduped: true,
          });
          continue;
        }
      }

      // Upload to storage
      const result = await storageService.uploadFile({
        body,
        key: key,
        contentType,
        disposition: 'inline',
      });

      if (!result.success) {
        console.error('[API] Upload failed:', result.error);
        return respErr(result.error || 'Upload failed');
      }

      console.log('[API] Upload success:', result.url);

      if (!isAdmin) {
        const rejected = await moderateUpload(
          result.url || '',
          result.key || key,
          true
        );
        if (rejected) return rejected;
      }

      uploadResults.push({
        url: result.url,
        key: result.key,
        filename: file.name,
        deduped: false,
      });
    }

    console.log(
      '[API] All uploads complete. Returning URLs:',
      uploadResults.map((r) => r.url)
    );

    return respData({
      urls: uploadResults.map((r) => r.url),
      results: uploadResults,
    });
  } catch (e) {
    console.error('upload image failed:', e);
    return respErr('upload image failed');
  }
}
