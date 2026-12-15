import { render } from '@react-email/components';
import { Resend, type CreateEmailOptions } from 'resend';

import type {
  EmailConfigs,
  EmailMessage,
  EmailProvider,
  EmailSendResult,
} from '.';

/**
 * Resend email provider configs
 * @docs https://resend.com/docs/send-with-nextjs
 */
export interface ResendConfigs extends EmailConfigs {
  apiKey: string;
  defaultFrom?: string;
}

/**
 * Resend email provider implementation
 * @website https://resend.com/
 */
/**
 * Resend answers 429 daily_quota_exceeded / monthly_quota_exceeded when the
 * plan's quota is used up (https://resend.com/docs/api-reference/errors,
 * checked 2026-12-15). After that this instance skips that API key until the
 * quota can have reset, so the EmailManager goes straight to the next
 * provider. The pause is per key: a new key in settings is tried at once.
 * Monthly quotas reset on the billing date, which we don't know, so that
 * pause is one hour
 * (https://resend.com/docs/knowledge-base/account-quotas-and-limits).
 */
const resendPausedUntil = new Map<string, number>();

export function resendPauseUntil(
  status: number | null | undefined,
  name: string | undefined,
  now = Date.now()
) {
  if (status !== 429) return 0;
  const d = new Date(now);
  if (name === 'daily_quota_exceeded')
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  if (name === 'monthly_quota_exceeded') return now + 60 * 60 * 1000;
  return 0;
}

/** Errors after which Resend surely did not send and another provider may. */
export function resendShouldFailover(status: number | null | undefined) {
  return (
    status === 401 ||
    status === 403 ||
    status === 429 ||
    (typeof status === 'number' && status >= 500)
  );
}

const RESEND_NAME_STATUS: Record<string, number> = {
  daily_quota_exceeded: 429,
  monthly_quota_exceeded: 429,
  rate_limit_exceeded: 429,
  missing_api_key: 401,
  invalid_api_key: 403,
  restricted_api_key: 403,
  internal_server_error: 500,
};

export function resetResendPause() {
  resendPausedUntil.clear();
}

// The SDK reports a non-JSON error response (a gateway 502/503 page) as
// application_error "Internal server error..." with no status; a network
// failure uses the same name with "Unable to fetch data...", which must not
// fail over because Resend may already have sent the mail.
export function resendStatusFromError(err: {
  statusCode?: number | null;
  name?: string;
  message?: string;
}): number | undefined {
  if (typeof err.statusCode === 'number') return err.statusCode;
  if (
    err.name === 'application_error' &&
    err.message?.startsWith('Internal server error.')
  )
    return 502;
  return RESEND_NAME_STATUS[err.name ?? ''];
}

export class ResendProvider implements EmailProvider {
  readonly name = 'resend';
  configs: ResendConfigs;

  private client: Resend;

  constructor(configs: ResendConfigs) {
    this.configs = configs;
    this.client = new Resend(configs.apiKey);
  }

  async sendEmail(email: EmailMessage): Promise<EmailSendResult> {
    if (Date.now() < (resendPausedUntil.get(this.configs.apiKey) ?? 0)) {
      return {
        success: false,
        error: 'Resend quota used up, paused until it resets',
        provider: this.name,
        failover: true,
      };
    }
    try {
      // Convert our format to Resend format
      const resendEmail: Partial<CreateEmailOptions> = {
        from: email.from || this.configs.defaultFrom || '',
        to: Array.isArray(email.to) ? email.to : [email.to],
        subject: email.subject,
      };

      // Add optional fields only if they exist
      if (email.cc) {
        resendEmail.cc = Array.isArray(email.cc) ? email.cc : [email.cc];
      }
      if (email.bcc) {
        resendEmail.bcc = Array.isArray(email.bcc) ? email.bcc : [email.bcc];
      }
      if (email.text) {
        resendEmail.text = email.text;
      }
      if (email.html) {
        resendEmail.html = email.html;
      }
      if (email.replyTo) {
        resendEmail.replyTo = email.replyTo;
      }
      if (email.attachments) {
        resendEmail.attachments = email.attachments.map((att) => ({
          filename: att.filename,
          content: att.content,
          content_type: att.contentType,
        }));
      }
      if (email.tags) {
        resendEmail.tags = email.tags.map((tag) => ({
          name: 'category',
          value: tag,
        }));
      }
      if (email.headers) {
        resendEmail.headers = email.headers;
      }

      if (email.react) {
        // Explicitly render React to HTML for better compatibility (especially on Edge/Workers)
        const html = await render(email.react);
        resendEmail.html = html;
      }

      const result = await this.client.emails.send(
        resendEmail as CreateEmailOptions
      );

      if (result.error) {
        // The API body carries statusCode; fall back to the error name.
        const err = result.error as {
          statusCode?: number | null;
          name?: string;
          message?: string;
        };
        const name = err.name;
        const statusCode = resendStatusFromError(err);
        const pause = resendPauseUntil(statusCode, name);
        if (pause) resendPausedUntil.set(this.configs.apiKey, pause);
        console.warn('[email] resend failed', { statusCode, name });
        return {
          success: false,
          error: result.error.message,
          provider: this.name,
          failover: resendShouldFailover(statusCode),
        };
      }

      return {
        success: true,
        messageId: result.data?.id,
        provider: this.name,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
        provider: this.name,
      };
    }
  }
}

/**
 * Create Resend provider with configs
 */
export function createResendProvider(configs: ResendConfigs): ResendProvider {
  return new ResendProvider(configs);
}
