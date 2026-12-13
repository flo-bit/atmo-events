import { describeError } from '@atmo-dev/groups';
import { groupsEnabled } from '#lib/groups/server/enabled.js';
import {
	isDeclared,
	readCachedProfiles,
	readPublicMeta,
	readPublicPicture,
	resolveGroup,
	storeCachedProfile
} from '#lib/groups/server/group.js';
import { groups } from '#lib/groups/server/groups.js';
import { isSpaceRefused } from '#lib/groups/server/xrpc.js';
import { isPictureCid } from '#lib/private-events/pictures.js';

// A public group's picture. Its bytes are kept in the group's meta space, which a browser cannot
// read on its own, so atmo reads them as anyone, at the host the group's DID document names, and
// passes them on: only the picture the copy of its profile kept here names and its about record
// still names, only for a group the index lists as declared (so one moderation hid shows no
// picture either), and only while that host lets anyone read the space.

/** For a picture that isn't served: not a group, not its picture, not public. Not cached, so one
 *  just set shows at once. */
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

function unavailable(): Response {
	return new Response('This picture could not be read right now.', {
		status: 503,
		headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }
	});
}

export async function GET({ params }) {
	if (!groupsEnabled() || !isPictureCid(params.cid)) return notFound();
	const group = await resolveGroup(params.actor);
	const origin = group && groups().allowedOrigin(group.pds);
	if (!group || !origin) return notFound();
	const picture = (await readCachedProfiles([group.did])).get(group.did)?.avatar;
	if (picture?.cid !== params.cid) return notFound();

	let declared: boolean;
	try {
		declared = await isDeclared(group.did);
	} catch (e) {
		console.error(`[groups] the declaration could not be read for a picture: ${describeError(e)}`);
		return unavailable();
	}
	if (!declared) return notFound();

	let current;
	let bytes;
	try {
		// The copy kept here may be older than the group's picture: an old one is not served.
		current = await readPublicMeta(group.did, origin);
		const avatar = current === 'closed' ? undefined : current.profile?.avatar;
		bytes =
			avatar?.cid === params.cid ? await readPublicPicture(group.did, origin, avatar.cid) : null;
	} catch (e) {
		// A refusal of this site, which trying again would not change.
		if (isSpaceRefused(e)) return notFound();
		console.error(`[groups] a group's picture could not be read: ${describeError(e)}`);
		return unavailable();
	}
	if (current === 'closed' || bytes === 'closed' || current.profile?.avatar?.cid !== params.cid) {
		// Private now, deleted, or another picture: its copy is replaced, so its name stops showing
		// with its picture, or shows with the new one.
		const now =
			current === 'closed' || bytes === 'closed' ? { profile: null, public: false } : current;
		await storeCachedProfile(group, now).catch((e) => {
			console.warn(`[groups] the cached profile could not be replaced: ${describeError(e)}`);
		});
		return notFound();
	}
	if (!bytes) return notFound();

	return new Response(bytes, {
		headers: {
			'content-type': current.profile.avatar.type,
			// Anyone may read it, so a shared cache may keep it, for no longer than a group that turned
			// private keeps showing its name.
			'cache-control': 'public, max-age=300',
			'x-content-type-options': 'nosniff',
			// Bytes the host's server chose, so nothing in them may run if opened on their own.
			'content-security-policy': "default-src 'none'; sandbox"
		}
	});
}
