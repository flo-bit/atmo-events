<script lang="ts">
	import { EventEditor } from '@atmo-dev/kit/events';
	import { user } from '#lib/atproto/auth.svelte.js';
	import GroupAccessNotice from '#lib/groups/components/GroupAccessNotice.svelte';
	import { createMemberEventAdapter } from '#lib/groups/member-event-adapter.js';
	import { MEMBER_EVENT_SCOPES } from '#lib/groups/scopes.js';
	import type { PageData } from './$types';

	// A member posting an event of their own in the group's calendar: the person is the host, as on
	// their own events, and the save goes to their own repo in the group's calendar space, where
	// atmo.garden shows it too. Not as the group, and not public.
	let { data }: { data: Extract<PageData, { postingAs: 'me' }> } = $props();

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: false,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});
	// A refused save, in the server's words, shown below the editor. The editor keeps what was typed.
	let refused: string | null = $state(null);
	let refusedNotice: HTMLElement | undefined = $state();
	let adapter = $derived(
		createMemberEventAdapter(
			data.group.did,
			viewer,
			(reason) => {
				refused = reason;
			},
			'new'
		)
	);

	$effect(() => {
		if (refused) refusedNotice?.scrollIntoView({ block: 'nearest' });
	});
</script>

{#if data.own.view === 'edit'}
	<p
		class="text-base-600 dark:text-base-400 mx-auto max-w-2xl px-6 pt-6 text-sm"
		data-testid="own-event-note"
	>
		Posted as you, in {data.group.name}. Only its members can see it, and it stays members-only.
		It's saved to your own copy in the group's calendar, which atmo.garden shows too. Only you can
		change it; group admins can take it down.
	</p>
	<EventEditor eventData={null} actorDid={data.own.did} rkey={data.rkey} {adapter} {viewer} />
	{#if refused}
		<div class="-mt-10 px-6 pb-12">
			<p
				bind:this={refusedNotice}
				role="alert"
				class="mx-auto max-w-3xl text-sm text-red-600 dark:text-red-400"
			>
				{refused}
			</p>
		</div>
	{/if}
{:else}
	<div class="mx-auto max-w-3xl px-6 py-8 sm:py-12">
		<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">New event</h1>
		{#if data.own.view === 'allow-posting'}
			<GroupAccessNotice
				access={data.own.access}
				did={data.own.did}
				scopes={MEMBER_EVENT_SCOPES}
				label="Allow posting your events"
				purpose="To post an event of your own in {data.group
					.name}, atmo needs your permission to write your own events in groups' calendars."
				refusal="Your server did not give atmo permission to write your events in groups, so it can't be posted here. You can still post it where the group keeps its events."
				spacesServer={data.own.spacesServer}
			/>
		{:else if data.own.view === 'grant'}
			<GroupAccessNotice
				access={data.own.access}
				did={data.own.did}
				purpose="A group's members-only events are kept at its group host. atmo needs your permission to open them for you."
				spacesServer={data.own.spacesServer}
			/>
		{:else}
			<p class="text-base-600 dark:text-base-400 mt-4 text-sm" role="status">
				{data.own.reason}
			</p>
		{/if}
	</div>
{/if}
