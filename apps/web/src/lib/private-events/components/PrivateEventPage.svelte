<script lang="ts">
	import MeetLink from '#lib/meet/MeetLink.svelte';
	import { Button, Icon } from '@atmo-dev/kit';
	import { Users } from '@sketchyicons/svelte';
	import InvitationDesignLink from '#lib/event-pages/InvitationDesignLink.svelte';
	import { EventView } from '@atmo-dev/kit/events';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import InvitationLink from '#lib/event-pages/InvitationLink.svelte';
	import { privateEventPath, singleEvent } from '../ids';
	import { pictureUrl } from '../pictures';
	import { createPrivateRsvpAdapter } from '../rsvp-adapter';
	import { GUEST_SCOPES, HOST_SCOPES } from '../scopes';
	import type { loadEventPage } from '../server/event-page';
	import { holdPrivateEmbeds } from '../embeds';
	import PrivateAttendees from './PrivateAttendees.svelte';
	import { privateCreatorAllowed } from '#lib/event-pages/creators.js';
	import SpacesAccessNotice from '#lib/components/SpacesAccessNotice.svelte';

	const empty = { going: [], interested: [], goingCount: 0, interestedCount: 0 };
	let { data }: { data: Awaited<ReturnType<typeof loadEventPage>> } = $props();
	holdPrivateEmbeds();

	// What the viewer has answered: the page's, until they answer here, so what follows from it
	// changes at once.
	let answered = $derived(data.view === 'event' ? (data.viewerRsvpStatus ?? null) : null);

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: false,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});
</script>

<svelte:head><meta name="robots" content="noindex" /></svelte:head>

{#if data.view === 'event'}
	{@const custom = data.customInvitation}
	{#if custom && data.viewerRsvpStatus !== 'notgoing'}
		<InvitationLink href={`${privateEventPath(data.actorDid, data.rkey)}/page`} />
	{/if}
	<!-- An event's space is its own, under the event's key. -->
	{@const adapter = createPrivateRsvpAdapter(
		singleEvent(data.actorDid, data.rkey),
		viewer,
		(status) => (answered = status)
	)}
	<!-- A private event has no public page to share, so the page offers no Bluesky post. Its
	     pictures load from atmo's own route, never a public CDN. -->
	{@const combined = !!data.named?.length}
	<!-- Kit's built-in attendee UI requires a DID and URL for every person. For a mixed list,
	     render both kinds together and reset Kit's local account-only list after a write. -->
	{#key combined ? answered : undefined}
		<EventView
			data={combined
				? {
						...data,
						attendees: empty,
						viewerRsvpStatus: answered,
						viewerRsvpRkey: answered ? data.rkey : null
					}
				: data}
			{adapter}
			{viewer}
			pageUrl={new URL(page.url.href)}
			share={false}
			mediaUrl={pictureUrl(data.rkey)}
		>
			{#snippet extraActions()}
				<MeetLink mode={data.eventData.mode} />
				{#if data.answersUnread}
					<p
						class="text-base-600 dark:text-base-400 text-sm"
						role="status"
						data-testid="answers-unread"
					>
						{#if data.needsReplyGrant}
							Update private event permissions in Guests to see RSVPs by name.
						{:else}
							Some answers couldn't be read just now. Try again shortly.
						{/if}
					</p>
				{/if}
				{#if data.isHost && viewer.did === data.actorDid}
					{@const params = { actor: data.actorDid, rkey: data.rkey }}
					<div class="flex flex-col gap-2">
						<a
							class="border-base-200 hover:bg-base-100 dark:border-base-700 dark:hover:bg-base-800 flex items-center justify-center gap-2 rounded-xl border px-4 py-2 text-sm font-medium"
							href={resolve('/(app)/p/[actor]/private/[rkey]/guests', params)}
							><Icon img={Users} size={18} /> Invite guests</a
						>
						{#if privateCreatorAllowed(data.actorDid)}
							<InvitationDesignLink
								href={resolve('/(app)/p/[actor]/private/[rkey]/design', params)}
							/>
						{/if}
					</div>
				{:else}
					<p class="text-base-600 dark:text-base-400 text-sm" data-testid="private-note">
						Private event. Only invited people can see it.
						{#if !answered && !data.answersUnread}Answer to let the host know you saw it.{/if}
					</p>
				{/if}
				{#if combined && viewer.did === data.viewerDid}
					<PrivateAttendees
						attendees={data.attendees}
						named={data.named}
						{viewer}
						{answered}
						previous={data.viewerRsvpStatus}
					/>
				{/if}
			{/snippet}
		</EventView>
	{/key}
{:else}
	<div class="mx-auto max-w-3xl px-6 py-8 sm:py-12">
		<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Private event</h1>
		{#if data.view === 'signed-out'}
			<p class="text-base-600 dark:text-base-400 mt-2">Sign in to see whether you were invited.</p>
			<Button class="mt-4" onclick={() => atProtoLoginModalState.show()}>Sign in</Button>
		{:else}
			<SpacesAccessNotice
				access={data.access}
				did={data.did}
				scopes={data.isHost ? HOST_SCOPES : GUEST_SCOPES}
				purpose={data.isHost
					? 'Your sign-in no longer lets atmo open your private events. Allow it again to see this one and its guest list.'
					: 'Private events are kept on the host’s server. atmo needs your permission to open them for you and save your answer in your own account.'}
				label={data.isHost ? 'Allow atmo again' : 'Allow atmo to open private events'}
				spacesServer={data.spacesServer}
			/>
		{/if}
	</div>
{/if}
