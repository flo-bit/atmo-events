<script lang="ts">
	import { EventEditor } from '@atmo-dev/kit/events';
	import type { FlatEventRecord } from '#lib/contrail.js';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { createPrivateEventAdapter } from '../editor-adapter';
	import { holdPrivateEmbeds } from '../embeds';
	import PagePicker from '#lib/event-pages/PagePicker.svelte';
	import { privateCreatorAllowed } from '#lib/event-pages/creators.js';
	import { eventPage } from '#lib/event-pages/page.js';
	import { pictureUrl } from '../pictures';

	// A host's own event.
	let {
		data
	}: {
		data: { eventData: FlatEventRecord; actorDid: string; rkey: string };
	} = $props();
	holdPrivateEmbeds();

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: false,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});
	const canChoose = $derived(
		user.did === data.actorDid && !!data.eventData.cid && privateCreatorAllowed(data.actorDid)
	);
	const previous = $derived(eventPage(data.eventData, data.actorDid));
	let selection = $derived(previous);
	let adapter = $derived(
		createPrivateEventAdapter(viewer, () => {
			if (!canChoose || (selection?.uri === previous?.uri && selection?.cid === previous?.cid))
				return;
			return { from: data.eventData.cid!, to: selection };
		})
	);
</script>

{#snippet customPage()}
	<PagePicker did={data.actorDid} privateEvent bind:selection />
{/snippet}

<EventEditor
	{...canChoose ? { eventPage: customPage } : {}}
	eventData={data.eventData}
	actorDid={data.actorDid}
	rkey={data.rkey}
	{adapter}
	{viewer}
	mediaUrl={pictureUrl(data.rkey)}
/>
