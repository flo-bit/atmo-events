<script lang="ts">
	import { EventEditor } from '@atmo-dev/kit/events';
	import { user } from '#lib/atproto/auth.svelte.js';
	import GroupAccessNotice from '#lib/groups/components/GroupAccessNotice.svelte';
	import { createMemberEventAdapter } from '#lib/groups/member-event-adapter.js';
	import { groupPictureUrl } from '#lib/groups/pictures.js';
	import { MEMBER_EVENT_SCOPES } from '#lib/groups/scopes.js';

	// A member editing the members-only event they posted in a group's calendar: the person is the
	// host, as on their own events, and the save goes to their own repo in the group's calendar
	// space, where atmo.garden shows it too.
	let { data } = $props();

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
		createMemberEventAdapter(data.group.did, viewer, (reason) => {
			refused = reason;
		})
	);

	$effect(() => {
		if (refused) refusedNotice?.scrollIntoView({ block: 'nearest' });
	});
</script>

<svelte:head><meta name="robots" content="noindex" /></svelte:head>

{#if data.view === 'edit'}
	<p
		class="text-base-600 dark:text-base-400 mx-auto max-w-2xl px-6 pt-6 text-sm"
		data-testid="members-only-note"
	>
		Members only. Only members of {data.group.name} can see it, and it stays members-only. Your changes
		are saved to your own copy in the group's calendar, which atmo.garden shows too.
	</p>
	<EventEditor
		eventData={data.eventData}
		actorDid={data.author}
		rkey={data.rkey}
		{adapter}
		{viewer}
		mediaUrl={groupPictureUrl(data.group.did, data.author, data.rkey)}
	/>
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
		<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Edit event</h1>
		{#if data.view === 'allow-editing'}
			<GroupAccessNotice
				access={data.access}
				did={data.did}
				scopes={MEMBER_EVENT_SCOPES}
				label="Allow editing your events"
				purpose="To save changes to an event you posted in {data.group
					.name}, atmo needs your permission to write your own events in groups' calendars."
				refusal="Your server did not give atmo permission to change your events in groups, so it can't be edited here. You can still edit it where you posted it."
				spacesServer={data.spacesServer}
			/>
		{:else}
			<GroupAccessNotice
				access={data.access}
				did={data.did}
				purpose="A group's members-only events are kept at its group host. atmo needs your permission to open them for you."
				spacesServer={data.spacesServer}
			/>
		{/if}
	</div>
{/if}
