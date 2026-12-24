<script lang="ts">
	import { EventEditor } from '@atmo-dev/kit/events';
	import { createGroupAdapter, groupViewer } from '#lib/groups/editor-adapter.js';
	import { groupPictureUrl } from '#lib/groups/pictures.js';

	let { data } = $props();

	let viewer = $derived(groupViewer(data.group));
	// A refused save or delete, in the server's words, shown below the editor, under its Delete
	// button. The editor keeps what was typed.
	let refused: string | null = $state(null);
	let refusedNotice: HTMLElement | undefined = $state();
	let adapter = $derived(
		createGroupAdapter(
			data.group.did,
			viewer,
			(reason) => {
				refused = reason;
			},
			data.placement
		)
	);

	$effect(() => {
		if (refused) refusedNotice?.scrollIntoView({ block: 'nearest' });
	});
</script>

{#if data.placement === 'members'}<p
		class="text-base-600 dark:text-base-400 mx-auto max-w-2xl px-6 pt-6 text-sm"
		data-testid="members-only-note"
	>
		Members only. Only members of {data.group.name} can see it, and it stays members-only.
	</p>{/if}

<EventEditor
	eventData={data.eventData}
	actorDid={data.group.did}
	rkey={data.rkey}
	{adapter}
	{viewer}
	mediaUrl={data.placement === 'members'
		? groupPictureUrl(data.group.did, data.group.did, data.rkey)
		: undefined}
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
