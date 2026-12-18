<script lang="ts">
	import { EventEditor } from '@atmo-dev/kit/events';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { createInAppAdapter } from '#lib/components/editor/adapter.js';

	import { eventPage, withPage } from '#lib/event-pages/page.js';

	let { data } = $props();

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: user.canPostToBluesky,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});
	let adapter = $derived(
		withPage(
			createInAppAdapter({
				viewer,
				editing: data.eventData?.cid
					? { did: data.actorDid, rkey: data.rkey, cid: data.eventData.cid }
					: undefined
			}),
			data.actorDid,
			() => eventPage(data.eventData, data.actorDid)
		)
	);
	// Local drafts for an existing event of the signed-in account's own, keyed by its
	// URI. The draft survives a new version, but Kit must reopen the form on the new base.
	let draftKey = $derived(
		user.did && data.eventData?.uri && data.actorDid === user.did
			? `${user.did}:${data.eventData.uri}`
			: undefined
	);
</script>

{#key `${draftKey}:${data.eventData?.cid}`}
	<EventEditor
		{draftKey}
		eventData={data.eventData}
		actorDid={data.actorDid}
		rkey={data.rkey}
		{adapter}
		{viewer}
	/>
{/key}
