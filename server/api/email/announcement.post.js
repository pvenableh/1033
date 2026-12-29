import sgMail from '@sendgrid/mail';
import {useDirectusAdmin, readItems, hasAdminAccess} from '~/server/utils/directus';
import {checkBoardMembership} from '~/server/utils/approvalPermissions';
import {boardAsOf, BOARD_SEAT_FIELDS} from '~/utils/boardAsOf';
import {loadAnnouncementAttachments} from '~/server/utils/announcementAttachments';

sgMail.setApiKey(process.env.SENDGRID_API_KEY);

/**
 * POST /api/email/announcement
 *
 * Unified email endpoint for ALL announcement types.
 * The announcement's `template` field controls which dynamic data is included,
 * and `sendgrid_template_id` controls which SendGrid template is used.
 *
 * ============================================================================
 * TEMPLATE ROUTING
 * ============================================================================
 *
 * template field        | sendgrid_template_id              | Extra data
 * ----------------------|-----------------------------------|---------------------------
 * "Generic"             | (default) d-035e7712976d45aaa5143 | title, subtitle, content, closing
 * "Parking"             | (default) d-035e7712976d45aaa5143 | title, subtitle, content, closing, vehicles, spot
 * "Welcome"             | d-b2bb8a47af7045a7a79f32761affda05| All person/unit data (see below)
 * (any custom)          | (whatever is set)                 | Base data + template-specific enrichment
 *
 * The "Welcome" template enriches each recipient with:
 *   - last_name, category, phone
 *   - mailbox (from units collection)
 *   - vehicles array (filtered to published)
 *   - pets array (filtered to published)
 *
 * ============================================================================
 * CC OPTIONS
 * ============================================================================
 *
 * cc_board (boolean)      — CCs lenoxplazaboard@gmail.com
 * cc_management (boolean) — CCs valentin@vteconsultingllc.com, office@vteconsultingllc.com
 *
 * ============================================================================
 * ATTACHMENTS
 * ============================================================================
 *
 * Files in the announcement's `attachments` field are attached to every message.
 * The endpoint reads them from Directus by `data.data.id`, so the Flow does not
 * need to send them. 20 MB total; a file that can't be read stops the whole send.
 *
 * ============================================================================
 * DIRECTUS FLOW SETUP
 * ============================================================================
 *
 * The Directus Flow calls:
 *   POST https://www.1033lenox.com/api/email/announcement
 * and must send header `x-announcement-secret: <ANNOUNCEMENT_FLOW_SECRET>`.
 * Without it only a signed-in admin or board member may send.
 *
 * Every message also gets `board` ([{name, title, icon}], officers first) and
 * `president` ({name, title, icon} | null): the board in office on the send date.
 *
 * To send a welcome email:
 *   1. Create an announcement in Directus with:
 *      - template: "Welcome"
 *      - sendgrid_template_id: "d-b2bb8a47af7045a7a79f32761affda05"
 *      - title: "Welcome to 1033 Lenox" (used as subject fallback)
 *   2. Add recipients (the new owner/tenant)
 *   3. Send via the Flow or admin UI — same as any other announcement
 *
 * The endpoint detects template === "Welcome" and fetches the extra
 * person/unit data needed for the welcome template automatically.
 *
 * ============================================================================
 * EXPECTED PAYLOAD (from Directus Flow or admin UI)
 * ============================================================================
 *
 * {
 *   "data": {
 *     "data": {
 *       "id": 42,
 *       "title": "Welcome to 1033 Lenox",
 *       "subtitle": "...",
 *       "content": "...",
 *       "template": "Welcome",
 *       "sendgrid_template_id": "d-b2bb8a47af7045a7a79f32761affda05",
 *       "urgent": false,
 *       "closing": "...",
 *       "url": "welcome-to-1033-lenox",
 *       "cc_board": true,
 *       "cc_management": false
 *     },
 *     "recipients": [
 *       {
 *         "people_id": {
 *           "id": 59,
 *           "email": "sbhamou@gmail.com",
 *           "first_name": "Mickael",
 *           "last_name": "Ohana",
 *           "category": "Owner",
 *           "phone": "(917) 833-4576",
 *           "unit": [{
 *             "units_id": {
 *               "number": "201",
 *               "parking_spot": "1",
 *               "mailbox": "201",
 *               "vehicles": [...],
 *               "pets": [...]
 *             }
 *           }]
 *         }
 *       }
 *     ]
 *   }
 * }
 *
 * ============================================================================
 */

// Default template for generic/parking announcements
const DEFAULT_TEMPLATE_ID = 'd-035e7712976d45aaa5143d8a1042aee7';

// Known template IDs for convenience (can be overridden per-announcement)
const TEMPLATE_IDS = {
	Welcome: 'd-b2bb8a47af7045a7a79f32761affda05',
};

/**
 * Build dynamic template data based on announcement template type.
 *
 * - Generic/Parking: announcement content + basic person data
 * - Welcome: full person profile (unit, parking, mailbox, vehicles, pets)
 */
function buildTemplateData(template, announcementData, person, unitData) {
	// Base data — always included regardless of template
	const base = {
		email: person.email,
		first_name: person.first_name,
		unit: unitData.number,
		spot: unitData.parkingSpot,
	};

	// Template-specific enrichment
	switch (template) {
		case 'Welcome':
			return {
				...base,
				// Person details
				last_name: person.last_name,
				category: person.category,
				phone: person.phone,
				// Unit details
				mailbox: unitData.mailbox,
				// Vehicles — only published
				vehicles: (unitData.vehicles ?? [])
					.filter((v) => v.status === 'published')
					.map((v) => ({
						make: v.make,
						model: v.model,
						color: v.color,
						license_plate: v.license_plate,
					})),
				// Pets — only published
				pets: (unitData.pets ?? [])
					.filter((p) => p.status === 'published')
					.map((p) => ({
						name: p.name,
						category: p.category,
						breed: p.breed,
					})),
			};

		case 'Parking':
			return {
				...base,
				// Announcement content
				title: announcementData.title,
				subtitle: announcementData.subtitle,
				urgent: announcementData.urgent,
				content: announcementData.content,
				url: announcementData.url,
				closing: announcementData.closing,
				// Parking-specific: include vehicles
				vehicles: (unitData.vehicles ?? []).map((v) => ({
					make: v.make,
					model: v.model,
					color: v.color,
					license_plate: v.license_plate,
				})),
			};

		case 'Generic':
		default:
			return {
				...base,
				// Announcement content
				title: announcementData.title,
				subtitle: announcementData.subtitle,
				urgent: announcementData.urgent,
				content: announcementData.content,
				url: announcementData.url,
				closing: announcementData.closing,
				// Generic still passes vehicles for backwards compatibility
				vehicles: (unitData.vehicles ?? []).map((v) => ({
					make: v.make,
					model: v.model,
					color: v.color,
					license_plate: v.license_plate,
				})),
			};
	}
}

/**
 * Build CC list based on announcement flags.
 */
function buildCcList(announcementData) {
	const cc = [];
	if (announcementData.cc_board) {
		cc.push({email: 'lenoxplazaboard@gmail.com'});
	}
	if (announcementData.cc_management) {
		cc.push({email: 'valentin@vteconsultingllc.com'});
		cc.push({email: 'office@vteconsultingllc.com'});
	}
	return cc;
}

const ARCHIVE_BCC = 'huestudios.com@gmail.com';
const normEmail = (e) => String(e || '').trim().toLowerCase();

/**
 * SendGrid rejects a message whose to/cc/bcc repeat an address (400: "each email
 * address in the personalization block should be unique"), which happened whenever
 * the board inbox was itself a recipient with cc_board on. Drop the repeats.
 */
function buildPersonalization(toEmail, cc) {
	const seen = new Set([normEmail(toEmail)]);
	const keep = (list) =>
		list.filter(({email}) => {
			const key = normEmail(email);
			if (!key || seen.has(key)) return false;
			seen.add(key);
			return true;
		});

	const personalization = {to: [{email: toEmail}]};
	const ccKept = keep(cc);
	if (ccKept.length) personalization.cc = ccKept;
	const bccKept = keep([{email: ARCHIVE_BCC}]);
	if (bccKept.length) personalization.bcc = bccKept;
	return personalization;
}

/**
 * Who may send: a signed-in admin or active board member (the admin announcement
 * pages), or the Directus Flow when ANNOUNCEMENT_FLOW_SECRET is set and the request
 * carries it in `x-announcement-secret`. Before this check the endpoint would send
 * any content to any address for anyone who POSTed to it.
 */
async function assertCanSend(event) {
	const secret = process.env.ANNOUNCEMENT_FLOW_SECRET;
	if (secret && getHeader(event, 'x-announcement-secret') === secret) return;

	const session = await getUserSession(event);
	if (!session?.user) {
		throw createError({statusCode: 401, statusMessage: 'Unauthorized', message: 'Sign in to send announcements'});
	}
	if (hasAdminAccess(session) || (await checkBoardMembership(session))) return;
	throw createError({statusCode: 403, statusMessage: 'Forbidden', message: 'Only board members can send announcements'});
}

/**
 * The board in office today, for the template's signature. Same rule as the
 * announcement's web page (`utils/boardAsOf.ts`). A lookup failure sends without it
 * rather than blocking the announcement.
 */
async function loadBoard() {
	try {
		const seats = await useDirectusAdmin().request(
			readItems('board_member', {fields: BOARD_SEAT_FIELDS, sort: ['sort'], limit: -1})
		);
		const board = boardAsOf(seats, new Date()).map(({name, title, icon}) => ({name, title, icon}));
		return {board, president: board.find((m) => m.title === 'President') || null};
	} catch (error) {
		console.error('Board lookup failed; sending without board data:', error?.message || error);
		return {board: [], president: null};
	}
}

export default defineEventHandler(async (event) => {
	await assertCanSend(event);

	const body = await readBody(event);
	const announcementData = body?.data?.data;
	const recipients = body?.data?.recipients;
	if (!announcementData || !Array.isArray(recipients)) {
		throw createError({
			statusCode: 400,
			statusMessage: 'Bad Request',
			message: 'Expected { data: { data: announcement, recipients: [] } }',
		});
	}
	const template = announcementData.template || 'Generic';

	// Resolve SendGrid template ID:
	// 1. Explicit sendgrid_template_id on the announcement (highest priority)
	// 2. Known template ID mapping by template name
	// 3. Default generic template
	const templateId = announcementData.sendgrid_template_id || TEMPLATE_IDS[template] || DEFAULT_TEMPLATE_ID;

	// Same for every recipient: CC list and the board signature.
	const cc = buildCcList(announcementData);
	const {board, president} = await loadBoard();
	const attachments = await loadAnnouncementAttachments(
		announcementData.id,
		body.data.attachments ?? announcementData.attachments
	);

	// One email per address, even if a person is linked twice or two people share an inbox.
	const sentTo = new Set();
	const messages = recipients
		.map((element) => {
			const person = element?.people_id;
			const key = normEmail(person?.email);
			if (!key || sentTo.has(key)) return null;
			sentTo.add(key);

			// Extract unit data
			const unitRaw = person.unit?.[0]?.units_id;
			const unitData = {
				number: unitRaw?.number ?? null,
				parkingSpot: unitRaw?.parking_spot ?? null,
				mailbox: unitRaw?.mailbox ?? null,
				vehicles: unitRaw?.vehicles ?? [],
				pets: unitRaw?.pets ?? [],
			};

			// Template-specific data, plus the board for the signature. Templates render
			// {{#each board}}{{name}} {{icon}} {{title}}{{/each}} and {{president.name}}.
			const dynamicTemplateData = {
				...buildTemplateData(template, announcementData, person, unitData),
				board,
				president,
				year: new Date().getFullYear(),
			};

			return {
				personalizations: [buildPersonalization(person.email.trim(), cc)],
				from: {
					email: 'mail@1033lenox.com',
					name: '1033 Lenox',
				},
				template_id: templateId,
				...(attachments.length && {attachments}),
				replyTo: {
					email: 'lenoxplazaboard@gmail.com',
					name: '1033 Lenox',
				},
				dynamicTemplateData,
				custom_args: {
					announcement_id: String(announcementData.id),
					recipient_email: person.email.trim(),
					template_type: template,
				},
				categories: ['1033 Lenox', template === 'Welcome' ? 'welcome' : 'announcements'],
			};
		})
		.filter(Boolean);

	if (messages.length === 0) {
		return {success: false, message: 'No valid recipients with email addresses', sent: 0, failed: []};
	}

	// Send each message on its own and report every outcome. `sgMail.send(array)` rejects
	// as a whole when one message fails even though the others went out, so the caller
	// saw a failure, left the announcement unsent, and a retry emailed everyone again.
	const results = await Promise.allSettled(messages.map((m) => sgMail.send(m)));
	const failed = results
		.map((r, i) =>
			r.status === 'rejected'
				? {
						email: messages[i].personalizations[0].to[0].email,
						error: r.reason?.response?.body?.errors?.[0]?.message || r.reason?.message || 'Send failed',
					}
				: null
		)
		.filter(Boolean);
	const sent = messages.length - failed.length;
	if (failed.length) console.error('SendGrid failures:', failed);

	return {
		// Some mail went out: the caller marks the announcement sent, so a retry can't
		// email those people twice. `failed` lists who needs a follow-up.
		success: sent > 0,
		message: failed.length
			? `${sent} of ${messages.length} email(s) sent; ${failed.length} failed`
			: `${sent} email(s) sent successfully`,
		sent,
		failed,
		template_used: templateId,
		template_type: template,
		attachment_count: attachments.length,
		board_size: board.length,
	};
});
