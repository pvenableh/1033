/**
 * POST /api/email/announcementFiles
 *
 * Old URL for announcements with attachments. `/api/email/announcement` now handles
 * them, so this is the same handler, including its `x-announcement-secret` check.
 */
export {default} from './announcement.post';
