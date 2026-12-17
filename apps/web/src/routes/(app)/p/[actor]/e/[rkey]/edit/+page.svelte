<script lang="ts">
	import { EventEditor } from '@atmo-dev/kit/events';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { createInAppAdapter } from '#lib/components/editor/adapter.js';

	import PagePicker from '#lib/event-pages/PagePicker.svelte';
	import { creatorAllowed } from '#lib/event-pages/creators.js';
	import { eventPage, withPage } from '#lib/event-pages/page.js';

	let { data } = $props();
	let selection = $derived(eventPage(data.eventData, data.actorDid));
	const canChoose = $derived(user.did === data.actorDid && creatorAllowed(data.actorDid));

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: user.canPostToBluesky,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});
	let adapter = $derived(withPage(createInAppAdapter({ viewer }), data.actorDid, () => selection));
</script>

{#snippet customPage()}
	<PagePicker did={data.actorDid} bind:selection />
{/snippet}

<EventEditor
	{...canChoose ? { eventPage: customPage } : {}}
	eventData={data.eventData}
	actorDid={data.actorDid}
	rkey={data.rkey}
	{adapter}
	{viewer}
/>
