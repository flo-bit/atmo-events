<script lang="ts">
	import { EventEditor } from '@atmo-dev/kit/events';
	import { createGroupAdapter, groupViewer } from '#lib/groups/editor-adapter.js';

	let { data } = $props();

	let viewer = $derived(groupViewer(data.group));
	// A refused save, in the server's words, shown below the editor by its Publish button. The
	// editor keeps what was typed.
	let refused: string | null = $state(null);
	let refusedNotice: HTMLElement | undefined = $state();
	let adapter = $derived(
		createGroupAdapter(data.group.did, viewer, (reason) => {
			refused = reason;
		})
	);

	$effect(() => {
		if (refused) refusedNotice?.scrollIntoView({ block: 'nearest' });
	});
</script>

<EventEditor eventData={null} actorDid={data.group.did} rkey={data.rkey} {adapter} {viewer} />
{#if refused}
	<!-- Lined up with the editor's right-hand column, where Publish is. -->
	<div class="-mt-10 px-6 pb-12">
		<p
			bind:this={refusedNotice}
			role="alert"
			class="mx-auto max-w-3xl text-sm text-red-600 md:pl-[calc(14rem+2.5rem)] lg:pl-[calc(16rem+2.5rem)] dark:text-red-400"
		>
			{refused}
		</p>
	</div>
{/if}
