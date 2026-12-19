<script lang="ts">
	import { Button } from '@atmo-dev/kit';
	import prompt from './prompt.txt?raw';

	let state = $state<'idle' | 'copying' | 'copied' | 'failed'>('idle');
	async function copy() {
		state = 'copying';
		try {
			await navigator.clipboard.writeText(prompt);
			state = 'copied';
		} catch {
			state = 'failed';
		}
	}
</script>

<svelte:head><title>Create an invitation WebTile | atmo.rsvp</title></svelte:head>

<article class="mx-auto w-full max-w-2xl space-y-6 px-5 pt-5 pb-12 sm:px-8 sm:pt-6">
	<div class="space-y-3">
		<h1 class="text-3xl font-semibold tracking-tight">Create an invitation WebTile</h1>
		<p>
			Paste this prompt into a coding agent and describe the look you want. Leave out real event
			details.
		</p>
		<div class="flex flex-wrap items-center gap-3">
			<Button onclick={copy} disabled={state === 'copying'}>Copy prompt</Button>
			<span role="status" class="text-sm">{state === 'copied' ? 'Prompt copied.' : ''}</span>
		</div>
		{#if state === 'failed'}
			<p role="alert">Could not copy. Select the prompt below and copy it manually.</p>
			<textarea
				readonly
				aria-label="Invitation prompt"
				class="w-full rounded-lg border p-3 text-sm"
				rows="6"
				value={prompt}></textarea>
		{/if}
	</div>
	<section class="space-y-1">
		<h2 class="text-lg font-semibold">Build one responsive screen</h2>
		<p>
			A WebTile is a small web page. Keep the date, place and RSVP buttons in view on phones.
			atmo.rsvp supplies the event, handles sign-in and asks guests to confirm each reply. Previews
			are read-only.
		</p>
	</section>
	<section class="space-y-1">
		<h2 class="text-lg font-semibold">Check the folder</h2>
		<p>
			Put <code>index.html</code>, <code>manifest.json</code> and a 640 × 320
			<code>preview.webp</code> at the top level. Use fictional details for this gallery image. Keep scripts,
			styles and artwork local. The limit is 100 files plus the manifest, 10 MiB total.
		</p>
		<p>
			<strong>All files stay public</strong> even after you remove the design. Check the code before previewing
			it. It can send event details and the original cover to other sites.
		</p>
	</section>
	<section class="space-y-1">
		<h2 class="text-lg font-semibold">Use it on an event</h2>
		<p>
			During the pilot, only eligible hosts can open <strong>Design invitation</strong>. Allow
			publishing if prompted, choose the built folder and review it. Select
			<strong>Publish template</strong>, then <strong>Save design</strong> to attach it.
		</p>
		<p>
			For a public event, choose <strong>From template</strong> before saving if your tile generates a
			link preview. Otherwise keep the default image.
		</p>
	</section>
</article>
