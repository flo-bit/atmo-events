<script lang="ts">
	import { EventView, StarterPackButton } from '@atmo-dev/kit/events';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { createInAppAdapter } from '#lib/components/editor/adapter.js';
	import { page } from '$app/state';
	import { openStarterPack } from '#lib/starter-packs/packs.remote.js';
	import { loadEventAttendees } from '#lib/contrail/attendees.remote.js';

	import { Button } from '@atmo-dev/kit';
	import { getContext } from 'svelte';
	import { resolve } from '$app/paths';
	import { allowedPublicEvent } from '#lib/event-pages/creators.js';
	import { eventPage, type AnswerState, type Counts } from '#lib/event-pages/page.js';
	import InvitationDesignLink from '#lib/event-pages/InvitationDesignLink.svelte';
	import InvitationLink from '#lib/event-pages/InvitationLink.svelte';
	import PublicPage from '#lib/event-pages/PublicPage.svelte';

	let { data } = $props();
	const shell = getContext<{ viewport: boolean; fallback: () => void }>('event-shell');
	const selection = $derived(
		allowedPublicEvent(data.eventData) && eventPage(data.pageRecord, data.actorDid)
	);
	const identity = $derived(`${data.eventData.uri}/${data.eventData.cid}/${user.did}`);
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

{#if data.eventViewport && shell?.viewport && selection && data.pageRecord && data.eventData.cid && data.viewerRsvpStatus !== 'notgoing'}
	{#key identity}
		<PublicPage
			did={data.actorDid}
			{selection}
			event={{ uri: data.eventData.uri, cid: data.eventData.cid }}
			value={data.pageRecord}
			account={viewer.did ?? undefined}
			profile={user.profile}
			initial={data.viewerRsvpRkey && data.viewerRsvpStatus
				? { rkey: data.viewerRsvpRkey, status: data.viewerRsvpStatus }
				: null}
			totals={{ going: data.attendees.goingCount, interested: data.attendees.interestedCount }}
			onexit={shell.fallback}
			onanswer={(answer, counts) => (change = { identity, answer, counts })}
		/>
	{/key}
{:else}
	{#key data.eventData.uri}
		{#if data.invitationPath && !data.eventViewport}
			<InvitationLink href={data.invitationPath} />
		{/if}
		<EventView
			data={nativeData}
			{adapter}
			{viewer}
			pageUrl={new URL(page.url.href)}
			shareUrlOverride={data.invitationPath
				? new URL(data.invitationPath, page.url.origin).href
				: undefined}
			loadAttendees={() => loadEventAttendees({ eventUri: data.eventData.uri })}
		>
			{#snippet extraActions()}
				<!-- A group's own event: the kit offers Edit to the account that made it, never to those who
					post for it, so they are sent to the group's form. -->
				{#if data.canEditAsGroup}
					<Button
						variant="secondary"
						class="w-full"
						href={resolve('/(app)/groups/[actor]/events/[rkey]/edit', {
							actor: data.actorDid,
							rkey: data.rkey
						})}>Edit event</Button
					>
				{/if}
				{#if !data.eventViewport && user.did === data.actorDid && allowedPublicEvent(data.eventData)}
					<InvitationDesignLink href={`/p/${data.actorDid}/e/${data.eventData.rkey}/design`} />
				{/if}
			{/snippet}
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
