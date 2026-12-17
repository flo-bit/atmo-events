import { load as loadPublicEvent } from '../../e/[rkey]/+page.server';

export async function load(event) {
	const data = await loadPublicEvent(event);
	return { ...data, eventViewport: !!data.invitationPath };
}
