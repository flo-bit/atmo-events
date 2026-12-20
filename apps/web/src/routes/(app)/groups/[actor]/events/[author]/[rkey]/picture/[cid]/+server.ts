import { isDid } from '@atcute/lexicons/syntax';
import { isHttpError } from '@sveltejs/kit';
import { holdsGuestGrant } from '#lib/private-events/scopes.js';
import { isPictureCid } from '#lib/private-events/pictures.js';
import { callerSession } from '#lib/private-events/server/caller.js';
import { groupView } from '#lib/groups/server/context.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';
import { readMembersOnlyEventPicture } from '#lib/groups/server/picture.js';
import { errorKind } from '#lib/groups/server/xrpc.js';

// One picture of a members-only group event: the group's own (`author` is the group) or one a
// member posted. Its bytes are kept in the group's calendar space, so atmo reads them with the
// viewer's own access and passes them on, only to a member who can read the event.

/** For anyone who must not tell why: not signed in, not a member, no such event, a CID the event
 *  doesn't cite. Not cached, so someone just let in sees the picture at once. */
function notFound(): Response {
	return new Response('Not found', {
		status: 404,
		headers: {
			'content-type': 'text/plain; charset=utf-8',
			'cache-control': 'no-store',
			'x-content-type-options': 'nosniff'
		}
	});
}

export async function GET({ params, locals }) {
	requireGroupsEnabled();
	if (!isPictureCid(params.cid) || !isDid(params.author) || !locals.did) return notFound();
	const person = await callerSession(locals.session ?? null);
	if (!person) return notFound();
	let found;
	try {
		const group = await groupView(params.actor, locals.did, person);
		// A member whose own sign-in reads the calendar: never through a link, which reads only the
		// group's own records and has no credential to read a picture with.
		if (group.member !== true || !holdsGuestGrant(person.scope)) return notFound();
		found = await readMembersOnlyEventPicture(
			person,
			group.did,
			params.author,
			params.rkey,
			params.cid
		);
	} catch (e) {
		// An unknown, undeclared or concealed group answers as a group they are not in.
		if (isHttpError(e, 404)) return notFound();
		// Its kind only: a message can name the space, the person or the picture.
		console.error(`[groups] a members-only picture unread: ${errorKind(e)}`);
		return new Response('This picture could not be read right now.', {
			status: 503,
			headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
		});
	}
	if (!found) return notFound();
	return new Response(found.bytes, {
		headers: {
			'content-type': found.type,
			// Never kept: the address is the same for every viewer, so a browser's copy would show the
			// picture to someone who has left, or to another account in the same browser, without
			// the access check that decides it.
			'cache-control': 'private, no-store',
			'x-content-type-options': 'nosniff',
			// Bytes another server chose, so nothing in them may run if opened on their own.
			'content-security-policy': "default-src 'none'; sandbox"
		}
	});
}
