<script lang="ts" module>
	import type { PreviewImage } from './preview-image';
	// A template choice can be pending generation, not yet a savable image.
	export type PreviewChoice = PreviewImage | { mode: 'generated' } | { mode: 'default' };
</script>

<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Button } from '@atmo-dev/kit';
	import type { TileAtproto } from '@atmo-dev/kit/tiles';
	import type { PageRef } from './page';
	import type { Folder } from './folder';
	import type { publicHost } from './player';
	import LivePreview from './LivePreview.svelte';
	import { generatedImage, uploadImage, width, height, type SavedPreview } from './preview-image';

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
		draft?: PreviewChoice;
		onchange: (change?: PreviewChoice) => void;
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
	let cancel: (() => void) | undefined;
	const displayed = $derived(draft ?? saved);
	const mode = $derived(displayed?.mode ?? 'default');
	const folder = $derived('files' in selection);
	const options = [
		['generated', 'From template'],
		['default', 'Use default'],
		['uploaded', 'Upload image']
	] as const;
	function select(choice: PreviewChoice['mode']) {
		if (choice === 'uploaded') return picker.click();
		if (draft?.mode === choice) return;
		failure = '';
		onpending(false);
		onchange(choice === 'default' ? { mode: 'default' } : { mode: 'generated' });
	}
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
	onDestroy(() => cancel?.());

	// Distinct, fixed messages show which stage failed without exposing template output.
	const failures = {
		upload: 'Choose a smaller JPEG or PNG up to 10 MB.',
		refused: 'This template could not generate a preview.',
		invalid: 'This template returned an unusable image.',
		stopped: 'The preview stopped before it finished.',
		timeout: 'The preview took too long.'
	};

	// Save waits for this exact session. Teardown settles the wait without a write.
	export function generate() {
		return new Promise<PreviewImage | undefined>((resolve) => begin(undefined, resolve));
	}
	function begin(file?: File, resolve?: (result?: PreviewImage) => void) {
		if (working || (disabled && !resolve)) return resolve?.();
		failure = '';
		working = file ? 'Preparing image…' : 'Generating preview…';
		if (!resolve) onpending(true);
		const timeout = setTimeout(() => finish(undefined, 'timeout'), 15000);
		function stop() {
			clearTimeout(timeout);
			cancel = undefined;
		}
		cancel = () => {
			stop();
			resolve?.();
		};
		const session = cancel;
		function finish(image?: Blob, reason: keyof typeof failures = file ? 'upload' : 'stopped') {
			if (session !== cancel) return;
			stop();
			request = undefined;
			working = '';
			if (image) {
				const result: PreviewImage = { mode: file ? 'uploaded' : 'generated', image };
				// Upload and folder drafts must be visible before save or publish.
				if (resolve) resolve(result);
				else onchange(result);
			} else {
				if (resolve) resolve();
				else onpending(false);
				failure = failures[reason];
				if (!file)
					failure += folder
						? ' Retry or choose another option.'
						: ' Retry with Save design or choose another option.';
			}
		}
		if (file) {
			void uploadImage(file).then(
				(image) => finish(image),
				() => finish()
			);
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
				if (session !== cancel || !request) return;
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
	<div class="flex flex-wrap gap-1" role="group" aria-label="Link preview">
		{#each options as [choice, label] (choice)}
			<Button
				size="sm"
				variant={mode === choice ? 'primary' : 'secondary'}
				class="px-2"
				aria-pressed={mode === choice}
				disabled={disabled || !!working}
				onclick={() => select(choice)}>{label}</Button
			>
		{/each}
	</div>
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
					if (draft && 'image' in draft) {
						if (!working) onpending(false);
						onchange();
						failure = 'Could not display this image.';
					}
				}}
			/>
		{/key}
	{:else if broken}
		<p class="text-sm" role="alert">Saved preview unavailable.</p>
	{:else if mode === 'default'}
		<p class="text-base-500 text-sm">Uses the standard event image.</p>
	{:else if mode === 'generated' && !working}
		<p class="text-base-500 text-sm">Generates when you save.</p>
	{/if}
	{#if folder && mode === 'generated'}
		<Button size="sm" variant="secondary" disabled={disabled || !!working} onclick={() => begin()}
			>Preview image</Button
		>
	{/if}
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
	{#if working && !disabled}<p class="text-sm" role="status">{working}</p>{/if}
	{#if failure}<p class="text-sm" role="alert">{failure}</p>{/if}
	{#if draft && 'image' in draft && !disabled}<p class="text-sm">
			{'files' in selection
				? 'Publish the template, then save the design to make this image public.'
				: 'Saving makes this image public.'}
		</p>{/if}
	<!-- Bind callbacks to this session even if a stop arrives during teardown. -->
	{#each request ? [request] : [] as active (active)}
		<LivePreview {did} {selection} {policy} {start} dataRequest={active} onfailure={active.fail} />
	{/each}
</section>
