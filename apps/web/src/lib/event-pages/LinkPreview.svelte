<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Button } from '@atmo-dev/kit';
	import type { TileAtproto } from '@atmo-dev/kit/tiles';
	import type { PageRef } from './page';
	import type { Folder } from './folder';
	import type { publicHost } from './player';
	import LivePreview from './LivePreview.svelte';
	import {
		generatedImage,
		uploadImage,
		width,
		height,
		type SavedPreview,
		type PreviewImage,
		type PreviewChange
	} from './preview-image';

	let {
		did,
		selection,
		policy,
		start,
		disabled,
		saved,
		draft,
		onchange,
		onpending
	}: {
		did: string;
		selection: PageRef | Folder;
		policy: TileAtproto;
		start: () => ReturnType<typeof publicHost>;
		disabled: boolean;
		saved: SavedPreview | PreviewImage | null;
		draft?: PreviewChange;
		onchange: (change?: PreviewChange) => void;
		onpending: (pending: boolean) => void;
	} = $props();
	let picker: HTMLInputElement;
	let failure = $state('');
	let working = $state('');
	let request = $state.raw<{
		payload: unknown;
		onPayload: (reply: unknown) => void;
		fail: () => void;
	}>();
	let session: AbortController | undefined;
	const displayed = $derived(draft ?? saved);
	let src = $state('');
	let broken = $state(false);
	$effect(() => {
		broken = false;
		if (displayed && 'image' in displayed) {
			const url = URL.createObjectURL(displayed.image);
			src = url;
			return () => URL.revokeObjectURL(url);
		}
		src = displayed && 'url' in displayed ? displayed.url : '';
	});
	onDestroy(() => session?.abort());

	// Distinct, fixed messages show which stage failed without exposing template output.
	const failures = {
		upload: 'Choose a smaller JPEG or PNG up to 10 MB.',
		refused: 'This template could not generate a preview. Upload an image or use the default.',
		invalid: 'This template returned an unusable image. Upload an image or use the default.',
		stopped:
			'The preview stopped before it finished. Try again, upload an image or use the default.',
		timeout: 'The preview took too long. Try again, upload an image or use the default.'
	};

	function begin(file?: File) {
		if (disabled || working) return;
		failure = '';
		working = file ? 'Preparing image…' : 'Generating preview…';
		onpending(true);
		const owner = (session = new AbortController());
		const timeout = setTimeout(() => finish(undefined, 'timeout'), 15000);
		owner.signal.onabort = () => clearTimeout(timeout);
		function finish(image?: Blob, reason: keyof typeof failures = file ? 'upload' : 'stopped') {
			if (owner.signal.aborted) return;
			owner.abort();
			request = undefined;
			working = '';
			// Save stays disabled until the actual draft is visible, not just decoded.
			if (image) {
				onchange({ mode: file ? 'uploaded' : 'generated', image });
				return;
			}
			onpending(false);
			failure = failures[reason];
		}
		if (file) {
			void uploadImage(file).then(finish, () => finish());
			return;
		}
		if (!crypto.randomUUID) return finish(undefined, 'stopped');
		const requestId = crypto.randomUUID();
		request = {
			payload: { type: 'render-preview', requestId, width, height },
			fail: () => {
				// A reply tears down the player before PNG validation finishes.
				if (request) finish();
			},
			onPayload(reply) {
				if (owner.signal.aborted || !request) return;
				if (
					!reply ||
					typeof reply !== 'object' ||
					!('requestId' in reply) ||
					reply.requestId !== requestId ||
					!('type' in reply) ||
					(reply.type !== 'preview-image' && reply.type !== 'preview-error')
				)
					return;
				request = undefined;
				if (reply.type === 'preview-error') return finish(undefined, 'refused');
				void generatedImage(reply, requestId).then(
					(image) => finish(image),
					() => finish(undefined, 'invalid')
				);
			}
		};
	}
</script>

<section class="space-y-2">
	<h2 class="font-semibold">Link preview</h2>
	{#if src && !broken}
		{#key src}
			<img
				class="aspect-[1200/630] w-full rounded-lg"
				{src}
				alt="Invitation link preview"
				onload={() => {
					if (!working && draft && 'image' in draft) onpending(false);
				}}
				onerror={() => {
					broken = true;
					if (draft && draft.mode !== 'default') {
						if (!working) onpending(false);
						onchange();
						failure = 'Could not display this image.';
					}
				}}
			/>
		{/key}
	{:else if broken}
		<p class="text-sm" role="alert">Saved preview unavailable.</p>
	{:else}
		<p class="text-base-500 text-sm">Uses the standard event image.</p>
	{/if}
	<div class="flex flex-wrap gap-2">
		<Button size="sm" variant="secondary" disabled={disabled || !!working} onclick={() => begin()}
			>Generate</Button
		>
		<Button
			size="sm"
			variant="secondary"
			disabled={disabled || !!working}
			onclick={() => picker.click()}>Upload image</Button
		>
		{#if displayed && displayed.mode !== 'default'}
			<Button
				size="sm"
				variant="ghost"
				disabled={disabled || !!working}
				onclick={() => {
					failure = '';
					onpending(false);
					onchange(saved ? { mode: 'default' } : undefined);
				}}>Use default</Button
			>
		{/if}
	</div>
	<input
		type="file"
		hidden
		accept="image/jpeg,image/png"
		bind:this={picker}
		onchange={() => {
			const file = picker.files?.[0];
			picker.value = '';
			if (file) begin(file);
		}}
	/>
	{#if working}<p class="text-sm" role="status">{working}</p>{/if}
	{#if failure}<p class="text-sm" role="alert">{failure}</p>{/if}
	{#if draft && draft.mode !== 'default'}<p class="text-sm">
			{'files' in selection
				? 'Publish the template, then save the design to make this image public.'
				: 'Saving makes this image public.'}
		</p>{/if}
	<!-- Bind callbacks to this session even if a stop arrives during teardown. -->
	{#each request ? [request] : [] as active (active)}
		<LivePreview {did} {selection} {policy} {start} dataRequest={active} onfailure={active.fail} />
	{/each}
</section>
