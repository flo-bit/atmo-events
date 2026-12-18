<script lang="ts">
	import { onMount } from 'svelte';
	import type { TileAtproto } from '@atmo-dev/kit/tiles';
	import type { publicHost } from './player';
	import { pinned, type PageRef } from './page';

	let {
		did,
		selection,
		policy,
		start,
		small = false,
		dataRequest,
		onfailure
	}: {
		did: string;
		selection: PageRef;
		policy: TileAtproto | null;
		start: () => ReturnType<typeof publicHost>;
		small?: boolean;
		dataRequest?: { payload: unknown; onPayload: (payload: unknown) => void };
		onfailure: () => void;
	} = $props();
	let runtime = $state.raw<Awaited<ReturnType<typeof publicHost>>>(null);
	const pointer = $derived(pinned(selection, did));
	const externalPrivate = $derived(!!policy?.trustedEventAuthor && pointer?.did !== did);
	const boundPolicy = $derived(
		policy && externalPrivate ? { ...policy, trustedTilePublisher: pointer?.did } : policy
	);
	let width = $state(0);
	let closed = false;
	function failed() {
		// Player also emits stop as its keyed frame is being destroyed.
		queueMicrotask(() => {
			if (!closed) onfailure();
		});
	}
	onMount(() => {
		if (!pointer || !policy || (dataRequest && policy.trustedEventAuthor)) failed();
		else
			void start()
				.then((result) => {
					if (
						!closed &&
						result &&
						(!dataRequest || result.dataRequest) &&
						(!externalPrivate || result.trustedPublisher)
					)
						runtime = result;
					else failed();
				})
				.catch(failed);
		return () => {
			closed = true;
		};
	});
</script>

<!-- The transformed ancestor contains Kit's fixed viewport. This blocks input,
     not networking: private mounts always require a separate host decision. -->
<div
	inert
	aria-hidden="true"
	class="stage"
	bind:clientWidth={width}
	class:small
	class:exporting={!!dataRequest}
>
	{#if runtime && boundPolicy && pointer && width}
		<div class="screen" style:transform={`scale(${small ? width / 1080 : 1})`}>
			<runtime.Player
				{pointer}
				{...dataRequest ? { dataRequest, theme: false as const } : {}}
				host={runtime.host}
				pin
				allowFullscreen={false}
				title="Invitation preview"
				onstop={failed}
				atproto={boundPolicy}
				viewport
				onerror={failed}
			/>
		</div>
	{/if}
</div>

<style>
	.stage {
		position: relative;
		height: min(64dvh, 680px);
		pointer-events: none;
		overflow: hidden;
		contain: strict;
	}
	.exporting {
		position: fixed;
		left: 0;
		top: 0;
		width: 1200px;
		height: 630px;
		opacity: 0;
	}
	.small {
		position: absolute;
		inset: 0;
		height: 100%;
	}
	.screen {
		width: 100%;
		height: 100%;
		transform-origin: top left;
	}
	.small .screen {
		width: 1080px;
		height: 720px;
	}
	.screen :global(.tile-viewport) {
		height: 100%;
	}
</style>
