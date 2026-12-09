import { error, redirect } from '@sveltejs/kit';
import { groupPath } from '#lib/groups/server/context.js';
import { isDeclared } from '#lib/groups/server/group.js';
import {
	finishGroupLink,
	groupSignInAvailable,
	hasGroupSession
} from '#lib/groups/server/sign-in.js';

// Where the group's host returns after a person approves this site as the group. It sets
// no cookie: the browser stays signed in as that person. The sign-in library serves this client's
// metadata beside it; where to go after each outcome is said here.
export async function GET({ url, locals }) {
	if (!groupSignInAvailable()) error(404, 'Not found');
	const result = await finishGroupLink(url.searchParams);
	if (!result.ok) {
		console.error(`[groups] a group link was refused: ${result.reason}`);
		if (result.approvedAs) redirect(303, '/groups?link=other-group');
		// Finished, or approved at the host, as someone else than who started it, whatever link they
		// hold: the list says so.
		if (result.cause === 'other-account') redirect(303, '/groups?link=other-account');
		if (result.cause === 'no-approver') redirect(303, '/groups?link=no-approver');
		const unreachable = result.cause === 'unreachable';
		// Back to the group's page when it opens for them: they hold a link to it, which the page
		// shows as it was, or they asked there to post and the group is declared, so its page is
		// shown to anyone. Anyone else to the list: without a link, the page of a group that isn't
		// declared is not found. A declaration that can't be looked up counts as none.
		const { groupDid } = result;
		const person = locals.did;
		if (groupDid) {
			const held = !!person && (await hasGroupSession(groupDid, person).catch(() => false));
			const post = result.then === 'post';
			if (held || (post && (await isDeclared(groupDid).catch(() => false)))) {
				const notice = unreachable ? 'unreachable' : post ? 'declined' : 'not-approved';
				redirect(303, `${groupPath(groupDid)}?link=${notice}`);
			}
		}
		redirect(303, `/groups?link=${result.cause ?? 'failed'}`);
	}
	console.info(`[groups] ${result.groupDid} linked by ${locals.did}`);
	// Into the form for a new event when asked for to post, and the approval lets atmo post.
	// A link that could not post was dropped: the page says what to do next. Without the link, the
	// page of a group that isn't declared is a 404 to them, so the list says it instead.
	// Approved again without posting: the link they had is kept, and the list, which leads with it,
	// says why nothing changed.
	if (result.kept) redirect(303, '/groups?link=no-posting');
	if (result.dropped) {
		const declared = await isDeclared(result.groupDid).catch(() => false);
		redirect(
			303,
			declared ? `${groupPath(result.groupDid)}?link=no-posting` : '/groups?link=no-posting'
		);
	}
	if (result.then === 'post' && result.canPost) {
		redirect(303, groupPath(result.groupDid, 'events/new'));
	}
	redirect(303, `${groupPath(result.groupDid)}?link=linked`);
}
