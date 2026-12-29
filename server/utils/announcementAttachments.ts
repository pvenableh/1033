import { useDirectusAdmin, readItems, readFiles } from '~/server/utils/directus';

/** SendGrid caps a message at 30 MB, and base64 adds a third. */
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

export interface EmailAttachment {
  filename: string;
  type: string;
  content: string;
  disposition: 'attachment';
}

/** File ids from a payload's `attachments`: junction rows, expanded files, or bare UUIDs. */
function payloadFileIds(attachments: unknown): string[] {
  if (!Array.isArray(attachments)) return [];
  return attachments
    .map((item: any) => item?.directus_files_id?.id ?? item?.directus_files_id ?? item?.id ?? item)
    .filter((id): id is string => typeof id === 'string');
}

/**
 * The files to attach to an announcement email.
 *
 * Read from the announcement's `attachments` relation in Directus, so the caller
 * does not have to expand it. Files listed in the payload are used only when the
 * relation is empty.
 *
 * Throws rather than returning a partial list: a sent email can't be recalled.
 */
export async function loadAnnouncementAttachments(
  announcementId: number | string | undefined,
  payloadAttachments: unknown
): Promise<EmailAttachment[]> {
  const directus = useDirectusAdmin();

  let ids: string[] = [];
  if (announcementId) {
    const rows = await directus.request(
      readItems('announcements_files' as any, {
        filter: { announcements_id: { _eq: announcementId } },
        fields: ['directus_files_id'],
        limit: -1,
      })
    );
    ids = payloadFileIds(rows);
  }
  if (!ids.length) ids = payloadFileIds(payloadAttachments);
  if (!ids.length) return [];

  const files = (await directus.request(
    readFiles({
      filter: { id: { _in: ids } },
      fields: ['id', 'filename_download', 'type', 'filesize'],
      limit: -1,
    })
  )) as any[];

  const missing = ids.filter((id) => !files.some((f) => f.id === id));
  if (missing.length) {
    throw createError({ statusCode: 400, message: `Attachment file(s) not found: ${missing.join(', ')}` });
  }

  const totalBytes = files.reduce((sum, f) => sum + Number(f.filesize || 0), 0);
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw createError({
      statusCode: 400,
      message: `Attachments total ${(totalBytes / 1024 / 1024).toFixed(1)} MB; the limit is 20 MB`,
    });
  }

  const config = useRuntimeConfig();
  const url = config.public.directusUrl || process.env.DIRECTUS_URL;
  const token = config.staticToken || process.env.DIRECTUS_SERVER_TOKEN;

  return Promise.all(
    files.map(async (file) => {
      const response = await fetch(`${url}/assets/${file.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      // Without this check Directus's error body would be attached as the file.
      if (!response.ok) {
        throw createError({
          statusCode: 502,
          message: `Could not download attachment "${file.filename_download}" (${response.status})`,
        });
      }
      return {
        // filename_download keeps the extension; the file's title usually doesn't.
        filename: file.filename_download,
        type: file.type || 'application/octet-stream',
        content: Buffer.from(await response.arrayBuffer()).toString('base64'),
        disposition: 'attachment' as const,
      };
    })
  );
}
