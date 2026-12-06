/**
 * Words that are in (nearly) every event's search text and so narrow nothing. The index covers
 * `mode` and `status`, whose values are NSIDs such as `community.lexicon.calendar.event#scheduled`,
 * and FTS5 splits those into words: in December 2026 `community`, `lexicon`, `calendar`, `event`
 * and `scheduled` each matched 149,000 of 171,000 events, and `inperson` 103,000.
 *
 * A list filtered by one of them alone reads every match before it returns its twenty: 650,000
 * rows and six seconds in D1 for `/topics/community`, after which D1 refused every query for
 * some seconds ("D1 DB is overloaded"). The words can go once `mode` and `status` leave
 * `searchable` in contrail.config.ts, which rebuilds the index and so belongs with a new database
 * generation.
 */
const EVERY_EVENT_WORDS = new Set([
	'community',
	'lexicon',
	'calendar',
	'event',
	'scheduled',
	'inperson'
]);

/** Whether this word, as FTS5 reads it (lower case, punctuation dropped), is one of them. */
export function isEveryEventWord(word: string): boolean {
	return EVERY_EVENT_WORDS.has(word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, ''));
}

/** Treat free text as literal FTS5 terms, not operators, column names or syntax.
 * Keep whitespace-separated terms conjunctive rather than requiring a phrase.
 * Server-generated topic expressions must not pass through this function.
 *
 * Empty when the text would not narrow a list: it is blank, or made only of words every event
 * carries. Beside another word those are kept, since the other word keeps the matches few. */
export function literalSearch(term: string): string {
	const words = term.trim().split(/\s+/).filter(Boolean);
	if (words.every(isEveryEventWord)) return '';
	return words.map((word) => `"${word.replaceAll('"', '""')}"`).join(' AND ');
}

/** Outside callers of the public API send `search` raw, and FTS5 rejects ordinary text such as
 * `example.com` as a syntax error, which reaches them as a 500. Valid expressions are left alone;
 * only a failed one is retried as literal terms. */
export async function withLiteralSearchFallback(
	request: Request,
	handle: (request: Request) => Promise<Response>
): Promise<Response> {
	const response = await handle(request);
	const url = new URL(request.url);
	const term = url.searchParams.get('search');
	if (response.status !== 500 || !term) return response;
	const literal = literalSearch(term);
	if (!literal || literal === term) return response;
	url.searchParams.set('search', literal);
	return handle(new Request(url, request));
}
