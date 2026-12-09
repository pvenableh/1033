/**
 * The board in office on a given date, for announcement signatures.
 *
 * Shared by the web version of an announcement (`pages/announcements/email/[url].vue`)
 * and the send endpoint (`server/api/email/announcement.post.js`), so the email and
 * its "view in browser" page always sign with the same people.
 */

export interface BoardSeat {
	id: number | string;
	status?: string | null;
	sort?: number | null;
	title?: string | null;
	icon?: string | null;
	year?: string | null;
	start?: string | null;
	finish?: string | null;
	person?: {first_name?: string | null; last_name?: string | null} | null;
}

export interface BoardSigner {
	id: number | string;
	name: string;
	title: string;
	icon: string;
}

/** Fields to request from `board_member` for `boardAsOf`. */
export const BOARD_SEAT_FIELDS = [
	'id',
	'status',
	'sort',
	'title',
	'icon',
	'year',
	'start',
	'finish',
	'person.first_name',
	'person.last_name',
];

const OFFICER_RANK: Record<string, number> = {President: 0, 'Vice President': 1, Secretary: 2, Treasurer: 3};

/**
 * Seats whose start/finish cover `date` (YYYY-MM-DD or ISO), officers first in rank order.
 * - Outgoing terms can run past the day a new board is seated; when two boards overlap,
 *   only the newest (by `year`, else start year) is kept.
 * - If no seat covers the date (a gap between terms), the published board is used.
 * - Draft seats are ignored.
 */
export function boardAsOf(seats: BoardSeat[] | null | undefined, date: string | Date = new Date()): BoardSigner[] {
	const asOf = (date instanceof Date ? date.toISOString() : date).slice(0, 10);
	const usable = (seats || []).filter((s) => s.status === 'published' || s.status === 'archived');
	const inOffice = (s: BoardSeat) => (!s.start || s.start <= asOf) && (!s.finish || s.finish >= asOf);
	const cohort = (s: BoardSeat) => s.year || s.start?.slice(0, 4) || '';

	let picked = usable.filter(inOffice);
	if (!picked.length) picked = usable.filter((s) => s.status === 'published');
	const newest = picked.reduce((max, s) => (cohort(s) > max ? cohort(s) : max), '');
	picked = picked.filter((s) => cohort(s) === newest);

	return picked
		.map((s) => ({
			id: s.id,
			name: [s.person?.first_name, s.person?.last_name]
				.map((n) => n?.trim())
				.filter(Boolean)
				.join(' '),
			title: s.title || 'Board Member',
			icon: s.icon?.trim() || '',
			rank: OFFICER_RANK[s.title || ''] ?? 99,
			sort: s.sort ?? 0,
		}))
		.filter((m) => m.name)
		.sort((a, b) => a.rank - b.rank || a.sort - b.sort)
		.map(({id, name, title, icon}) => ({id, name, title, icon}));
}
