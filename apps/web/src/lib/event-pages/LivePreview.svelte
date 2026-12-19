<script lang="ts">
	import { onMount } from 'svelte';
	import type { TileAtproto } from '@atmo-dev/kit/tiles';
	import type { publicHost } from './player';
	import { pinned, type PageRef } from './page';
	import { resource, type Folder } from './folder';

	let {
		did,
		selection,
		policy,
		start,
		small = false,
		dataRequest,
		onready,
		onfailure
	}: {
		did: string;
		selection: PageRef | Folder;
		policy: TileAtproto | null;
		start: () => ReturnType<typeof publicHost>;
		small?: boolean;
		dataRequest?: { payload: unknown; onPayload: (payload: unknown) => void };
		onready?: () => void;
		onfailure: () => void;
	} = $props();
	let runtime = $state.raw<Awaited<ReturnType<typeof publicHost>>>(null);
	const pointer = $derived('files' in selection ? null : pinned(selection, did));
	let container = $state<HTMLDivElement>();
	const externalPrivate = $derived(!!policy?.trustedEventAuthor && pointer?.did !== did);
	const boundPolicy = $derived(
		policy && externalPrivate ? { ...policy, trustedTilePublisher: pointer?.did } : policy
	);
	let width = $state(0);
	let closed = false;
	let ready = $state(false);
	function reveal() {
		if (closed || ready) return;
		ready = true;
		if (!small) onready?.();
	}
	// Kit signals load + handshake, not paint. Keep the opaque gallery art
	// above the fully visible iframe through context delivery and a paint.
	$effect(() => {
		if (!small || !ready) return;
		let frame = 0;
		const timer = setTimeout(() => {
			frame = requestAnimationFrame(() => {
				frame = requestAnimationFrame(() => {
					if (!closed) onready?.();
				});
			});
		}, 120);
		return () => {
			clearTimeout(timer);
			cancelAnimationFrame(frame);
		};
	});
	// Older players have no handshake callback. A frame load is a visual
	// fallback only, never a permission check or a successful export.
	function loaded(event: Event) {
		if (event.target instanceof HTMLIFrameElement && runtime && !runtime.readySignal) reveal();
	}
	function failed() {
		// Player also emits stop as its keyed frame is being destroyed.
		queueMicrotask(() => {
			if (!closed) onfailure();
		});
	}
	// Folder previews have no pointer or publisher. Never pass them to the pinned player.
	async function mountFolder(folder: Folder, atproto: TileAtproto, signal: AbortSignal) {
		const kit = await start();
		if (signal.aborted || !container) return;
		if (typeof kit?.mountTilePreview !== 'function') return failed();
		const dispose = await kit.mountTilePreview(container, {
			loadDomain: kit.loadDomain,
			name: folder.name,
			// Publication still needs the validated bytes even if the loader transfers its copy.
			files: folder.files.map(({ path, bytes }) => ({ ...resource(path), bytes: bytes.slice() })),
			scopes: folder.scopes,
			atproto,
			signal,
			...(dataRequest && { dataRequest }),
			onerror: failed
		});
		if (signal.aborted) dispose();
		else {
			signal.addEventListener('abort', dispose, { once: true });
			onready?.();
		}
	}
	onMount(() => {
		const controller = new AbortController();
		if (!policy || (dataRequest && policy.trustedEventAuthor)) failed();
		else if ('files' in selection)
			void mountFolder(selection, policy, controller.signal).catch(failed);
		else if (!pointer) failed();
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
			controller.abort();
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
	class:ready
	onloadcapture={loaded}
	class:exporting={!!dataRequest}
>
	{#if 'files' in selection}
		<div class="screen" bind:this={container}></div>
	{:else if runtime && boundPolicy && pointer && width}
		<div class="screen pinned" style:transform={`scale(${small ? width / 1080 : 1})`}>
			<runtime.Player
				{pointer}
				{...{ onready: reveal }}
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
	{#if !small && !ready && !dataRequest && pointer}
		<span class="text-base-500 absolute inset-0 grid place-items-center text-sm"
			>Loading preview…</span
		>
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
		height: 540px;
	}
	.stage:not(.small) .pinned {
		opacity: 0;
	}
	.stage:not(.small).ready .pinned {
		opacity: 1;
		/* Allow the tile to paint the context delivered at handshake. */
		transition: opacity 160ms ease-out 120ms;
	}
	@media (prefers-reduced-motion: reduce) {
		.stage:not(.small).ready .pinned {
			transition-duration: 0s;
		}
	}
	.screen :global(.tile-viewport) {
		height: 100%;
	}
</style>
