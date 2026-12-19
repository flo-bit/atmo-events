import { linkPreview } from '#lib/event-pages/link-preview.server.js';
import { load as loadPublicEvent } from '../../e/[rkey]/+page.server';

export async function load(event) {
	const data = await loadPublicEvent(event);
	const preview =
		data.invitationPath && data.pageRecord && !event.url.searchParams.has('native')
			? await linkPreview(data.actorDid, data.rkey, data.pageRecord)
			: null;
	return {
		...data,
		ogImage: preview ? new URL(preview.url, event.url).href : data.ogImage,
		eventViewport: !!data.invitationPath
	};
}
