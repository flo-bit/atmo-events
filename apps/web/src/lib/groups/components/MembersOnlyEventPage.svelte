<script lang="ts">
	import { Button, Icon } from '@atmo-dev/kit';
	import { EventView } from '@atmo-dev/kit/events';
	import { LockKeyhole } from '@sketchyicons/svelte';
	import { page } from '$app/state';
	import { resolve } from '$app/paths';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import GroupAccessNotice from '#lib/groups/components/GroupAccessNotice.svelte';
	import { groupPictureUrl } from '#lib/groups/pictures.js';
	import { cancelMembersOnlyRsvp } from '#lib/groups/members-only.remote.js';
	import { createMembersOnlyRsvpAdapter } from '#lib/groups/rsvp-adapter.js';
	import type { MembersOnlyEventPageData } from '#lib/groups/server/event-page.js';
	import { holdPrivateEmbeds } from '#lib/private-events/embeds.js';

	// A group's members-only event, the group's own or one a member posted there: built as a private
	// event's page is, with the group's words. Both its addresses show this.
	let { data }: { data: MembersOnlyEventPageData } = $props();
	holdPrivateEmbeds();

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: false,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});
	// The view keeps an answer just made or removed past a reload of the page, so it is built anew
	// for another account or event, and after each refusal. The view says only that something
	// failed, so the page shows the refusal's words, on the address they were said for.
	let refusals = $state(0);
	let refusal: { at: string; message: string } | null = $state(null);
	// A person kept out who still has an RSVP of their own to it: the one thing the page offers.
	let takingBack: 'idle' | 'working' | 'done' = $state('idle');
	let takeBackRefusal: string | null = $state(null);
	async function takeBack(away: Extract<MembersOnlyEventPageData, { view: 'take-back' }>) {
		takingBack = 'working';
		takeBackRefusal = null;
		try {
			await cancelMembersOnlyRsvp({
				groupDid: away.groupDid,
				rkey: away.rkey,
				...(away.author === away.groupDid ? {} : { author: away.author }),
				viewerDid: away.did
			});
			takingBack = 'done';
		} catch (e) {
			takingBack = 'idle';
			const said = (e as { body?: { message?: unknown } } | null)?.body?.message;
			takeBackRefusal = typeof said === 'string' ? said : "That didn't go through.";
		}
	}
	function onRefusal(message: string | null) {
		refusal = message === null ? null : { at: page.url.pathname, message };
		if (message !== null) refusals++;
	}
</script>

<svelte:head><meta name="robots" content="noindex" /></svelte:head>

{#if refusal && refusal.at === page.url.pathname}
	<p
		role="alert"
		data-testid="rsvp-refusal"
		class="text-base-950 dark:text-base-50 mx-auto max-w-3xl px-6 pt-8 text-sm"
	>
		{refusal.message}
	</p>
{/if}

{#if data.view === 'event'}
	{@const adapter = createMembersOnlyRsvpAdapter(
		data.group.did,
		data.rkey,
		viewer,
		data.actorDid,
		onRefusal
	)}
	{#key [viewer.did, data.group.did, data.actorDid, data.rkey, refusals].join(' ')}
		<!-- It has no public page to share, so the page offers no Bluesky post. -->
		<!-- Pictures load from atmo's own route for the event, which serves them to members only, never
		     from a public CDN. -->
		<EventView
			{data}
			{adapter}
			{viewer}
			pageUrl={new URL(page.url.href)}
			share={false}
			mediaUrl={groupPictureUrl(data.group.did, data.actorDid, data.rkey)}
		>
			{#snippet extraActions()}
				<!-- Private only while its calendar is still for members alone, as read now. -->
				<p class="text-base-600 dark:text-base-400 text-sm" data-testid="private-note">
					{#if data.calendarPrivacy === 'private'}
						<Icon img={LockKeyhole} size={12} class="mr-1 inline align-[-2px]" />Members only. Only
						members of {data.group.name} can see it.
					{:else if data.calendarPrivacy === 'public'}
						This event's calendar can now be read by more than the members of {data.group.name}, so
						it is no longer private.
					{:else}
						Whether this event is still for the members of {data.group.name} alone couldn't be checked
						just now.
					{/if}
				</p>
				{#if data.answersPartial}
					<p class="text-base-600 dark:text-base-400 text-sm" data-testid="answers-partial">
						Some members' RSVPs couldn't be read just now, so there may be more than these.
					</p>
				{/if}
				{#if !data.canRsvp}
					<p class="text-base-600 dark:text-base-400 text-sm" role="status">
						To RSVP, allow atmo to act for you in groups on
						<a
							class="text-accent-600 dark:text-accent-400 hover:underline"
							href={resolve('/(app)/groups/[actor]', { actor: data.group.did })}>the group's page</a
						>.
					</p>
				{/if}
				{#if data.canEdit}
					<Button
						variant="secondary"
						class="w-full"
						href={resolve('/(app)/groups/[actor]/events/[rkey]/edit', {
							actor: data.group.did,
							rkey: data.rkey
						})}>Edit event</Button
					>
				{/if}
			{/snippet}
		</EventView>
	{/key}
{:else if data.view === 'take-back'}
	<!-- The same words as the not-found page says, and nothing of the event or the group. -->
	<div class="mx-auto max-w-3xl px-6 py-8 sm:py-12" data-testid="take-back">
		<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Event not found</h1>
		<p class="text-base-600 dark:text-base-400 mt-2">
			If this is a members-only event, sign in as a member to see it.
		</p>
		{#if takingBack === 'done'}
			<p class="text-base-900 dark:text-base-50 mt-6" role="status">Your RSVP was removed.</p>
		{:else}
			<p class="text-base-600 dark:text-base-400 mt-6">
				You have an RSVP to it, saved in your own account.
			</p>
			<Button class="mt-4" disabled={takingBack === 'working'} onclick={() => takeBack(data)}
				>Remove your RSVP</Button
			>
			{#if takeBackRefusal}
				<p role="alert" class="text-base-950 dark:text-base-50 mt-3 text-sm">{takeBackRefusal}</p>
			{/if}
		{/if}
	</div>
{:else}
	<div class="mx-auto max-w-3xl px-6 py-8 sm:py-12">
		<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Members-only event</h1>
		{#if data.view === 'signed-out'}
			<p class="text-base-600 dark:text-base-400 mt-2">
				Sign in to see whether you are a member of {data.group.name}.
			</p>
			<Button class="mt-4" onclick={() => atProtoLoginModalState.show()}>Sign in</Button>
		{:else}
			<GroupAccessNotice
				access={data.access}
				did={data.did}
				purpose="A group's members-only events are kept at its group host. atmo needs your permission to open them for you and save your RSVP in your own account."
				spacesServer={data.spacesServer}
			/>
		{/if}
	</div>
{/if}
