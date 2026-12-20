<script lang="ts">
	import { EventEditor } from '@atmo-dev/kit/events';
	import type { EventVisibility, EventVisibilityOption } from '@atmo-dev/kit/events-data';
	import { withVisibilitySwitch } from '#lib/components/editor/adapter.js';
	import { createGroupAdapter, groupViewer } from '#lib/groups/editor-adapter.js';
	import type { PageData } from './$types';

	let { data }: { data: Extract<PageData, { postingAs: 'group' }> } = $props();

	const NO_PUBLIC = "Your role in this group doesn't let you post public events.";

	// The editor's own switch: the kit's two public choices, and its private one worded as the
	// group's members-only choice. A choice this person can't make stays in the switch, greyed out,
	// with the reason.
	let visibilityOptions = $derived<readonly (EventVisibility | EventVisibilityOption)[]>([
		...(['public', 'unlisted'] as const).map((value) =>
			data.postsPublic ? value : { value, unavailable: NO_PUBLIC }
		),
		{
			value: 'private',
			label: 'Members only',
			description:
				"Only the group's members can see it, and it can't be made public later. It has no image or repeats.",
			unavailable: data.membersOnlyUnavailable ?? undefined
		}
	]);
	// The switch always has a choice, so it starts on one this person can make; with none, there is
	// no form, only the reasons.
	// svelte-ignore state_referenced_locally
	const start: EventVisibility | null = data.postsPublic
		? 'public'
		: data.membersOnlyUnavailable === null
			? 'private'
			: null;
	let visibility = $state<EventVisibility>(start ?? 'public');
	let viewer = $derived(groupViewer(data.group));
	// A refused save, in the server's words, shown below the editor by its Publish button. The
	// editor keeps what was typed.
	let refused: string | null = $state(null);
	let refusedNotice: HTMLElement | undefined = $state();
	// As on /create: the editor stays as it is when the choice changes, so what was typed stays; only
	// where the event is saved changes. Public and Unlisted both go to the group's repo, and the
	// editor writes whether it is listed.
	let adapter = $derived(
		withVisibilitySwitch(
			createGroupAdapter(
				data.group.did,
				viewer,
				(reason) => {
					refused = reason;
				},
				visibility === 'private' ? 'members' : 'everyone'
			)
		)
	);

	$effect(() => {
		if (refused) refusedNotice?.scrollIntoView({ block: 'nearest' });
	});
</script>

{#snippet postedAs()}Posted as {data.group.name}, from its page.{/snippet}

{#if start === null}
	<div class="mx-auto max-w-2xl px-6 pt-12">
		<p class="text-base-600 dark:text-base-400 text-sm">{@render postedAs()}</p>
		<p class="text-base-600 dark:text-base-400 mt-4 text-sm">{NO_PUBLIC}</p>
		<p class="text-base-600 dark:text-base-400 mt-2 text-sm">{data.membersOnlyUnavailable}</p>
	</div>
{:else}
	<EventEditor
		eventData={null}
		actorDid={data.group.did}
		rkey={data.rkey}
		{adapter}
		{viewer}
		bind:visibility
		{visibilityOptions}
	/>
	<!-- Lined up with the editor's right-hand column, just below Publish. -->
	<div class="-mt-10 px-6 pb-12">
		<div class="mx-auto max-w-3xl text-sm md:pl-[calc(14rem+2.5rem)] lg:pl-[calc(16rem+2.5rem)]">
			<p class="text-base-600 dark:text-base-400">{@render postedAs()}</p>
			{#if refused}
				<p bind:this={refusedNotice} role="alert" class="mt-2 text-red-600 dark:text-red-400">
					{refused}
				</p>
			{/if}
		</div>
	</div>
{/if}
