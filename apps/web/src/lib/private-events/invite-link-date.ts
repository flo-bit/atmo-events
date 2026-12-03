// How a host's list names an invite link: by when it was made. Values only, so the page and its
// tests can both use it.

/** Short enough for one line of the event page's narrow column, beside Revoke: the day and the
 *  time, without the year, which tells apart links made on one day. A link from another year has
 *  the year in place of the time. `locale` is the browser's unless a test names one. */
export function inviteLinkDate(at: number, now = Date.now(), locale?: string): string {
	const made = new Date(at);
	return made.getFullYear() === new Date(now).getFullYear()
		? made.toLocaleString(locale, {
				month: 'short',
				day: 'numeric',
				hour: 'numeric',
				minute: '2-digit'
			})
		: made.toLocaleDateString(locale, { dateStyle: 'medium' });
}

/** In full, for the row's tooltip. */
export function inviteLinkDateInFull(at: number, locale?: string): string {
	return new Date(at).toLocaleString(locale, { dateStyle: 'medium', timeStyle: 'short' });
}
