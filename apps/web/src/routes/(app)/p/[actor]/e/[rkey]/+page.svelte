<script lang="ts">
	import { EventView, StarterPackButton } from '@atmo-dev/kit/events';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { createInAppAdapter } from '#lib/components/editor/adapter.js';
	import { page } from '$app/state';
	import { openStarterPack } from '#lib/starter-packs/packs.remote.js';
	import { loadEventAttendees } from '#lib/contrail/attendees.remote.js';

	import { onMount } from 'svelte';
	import { allowedPublicEvent } from '#lib/event-pages/creators.js';
	import { eventPage, type AnswerState, type Counts } from '#lib/event-pages/page.js';
	import PublicPage from '#lib/event-pages/PublicPage.svelte';

	let { data } = $props();
	let mounted = $state(false);
	onMount(() => {
		mounted = true;
	});
	const selection = $derived(
		allowedPublicEvent(data.eventData) && eventPage(data.pageRecord, data.actorDid)
	);
	const identity = $derived(`${data.eventData.uri}/${data.eventData.cid}/${user.did}`);
	let native = $state('');
	let change = $state<{ identity: string; answer: AnswerState; counts?: Counts }>();
	const current = $derived(change?.identity === identity ? change : null);
	const nativeData = $derived(
		current
			? {
					...data,
					viewerRsvpStatus: current.answer?.status ?? null,
					viewerRsvpRkey: current.answer?.rkey ?? null,
					attendees: {
						...data.attendees,
						goingCount: current.counts?.going ?? data.attendees.goingCount,
						interestedCount: current.counts?.interested ?? data.attendees.interestedCount
					}
				}
			: data
	);

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: user.canPostToBluesky,
		preferredSocialClient: user.preferredSocialClient,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});
	let adapter = $derived(createInAppAdapter({ viewer }));
</script>

{#if mounted && selection && data.pageRecord && data.eventData.cid && native !== identity && !page.url.searchParams.has('created') && !page.url.searchParams.has('native') && data.viewerRsvpStatus !== 'notgoing' && !!data.viewerRsvpStatus === !!data.viewerRsvpRkey}
	{#key identity}
		<PublicPage
			did={data.actorDid}
			{selection}
			event={{ uri: data.eventData.uri, cid: data.eventData.cid }}
			value={data.pageRecord}
			account={viewer.did ?? undefined}
			initial={data.viewerRsvpRkey && data.viewerRsvpStatus
				? { rkey: data.viewerRsvpRkey, status: data.viewerRsvpStatus }
				: null}
			totals={{ going: data.attendees.goingCount, interested: data.attendees.interestedCount }}
			onexit={() => (native = identity)}
			onanswer={(answer, counts) => (change = { identity, answer, counts })}
		/>
	{/key}
{:else}
	{#key data.eventData.uri}
		<EventView
			data={nativeData}
			{adapter}
			{viewer}
			pageUrl={new URL(page.url.href)}
			loadAttendees={() => loadEventAttendees({ eventUri: data.eventData.uri })}
		>
			{#snippet attendeeActions({ goingCount, interestedCount })}
				{#if data.starterPacksEnabled && goingCount + interestedCount > 5}
					{#key data.eventData.uri}
						<StarterPackButton
							eventUri={data.eventData.uri}
							socialClient={user.preferredSocialClient}
							openPack={async (eventUri) => (await openStarterPack({ eventUri })).url}
						/>
					{/key}
				{/if}
			{/snippet}
		</EventView>
	{/key}
{/if}
