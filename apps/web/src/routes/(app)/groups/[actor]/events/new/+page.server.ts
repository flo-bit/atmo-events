import { error, redirect } from '@sveltejs/kit';
import { now as tidNow } from '@atcute/tid';
import { GROUP_NOT_FOUND, groupPath, groupView } from '#lib/groups/server/context.js';
import { requireGroupsEnabled } from '#lib/groups/server/enabled.js';

export async function load({ params, locals, setHeaders }) {
	requireGroupsEnabled();
	setHeaders({ 'cache-control': 'no-store' });
	const group = await groupView(params.actor, locals.did);
	if (!group.linked) {
		// Their link was dropped just now, since their role no longer lets it post: the group's page
		// says so. A link that can't post is never `linked`, so the editor opens only for one that can.
		if (group.roleRefused) redirect(303, `${groupPath(group.did)}?link=no-posting`);
		// Still linked, but not by a link that works now (the host can't be reached, won't show the
		// group, or the link stopped working): the group's page offers what can still be done.
		if (group.hasLink) redirect(303, groupPath(group.did));
		error(404, GROUP_NOT_FOUND);
	}
	return {
		pageTitle: `New event - ${group.name}`,
		group: { did: group.did, handle: group.handle, name: group.name },
		rkey: tidNow()
	};
}
