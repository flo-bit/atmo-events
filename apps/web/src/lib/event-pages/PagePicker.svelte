<script lang="ts">
	import { Button, Modal } from '@atmo-dev/kit';
	import { requestPermissions } from '@svelte-atproto/oauth/client';
	import { EVENT_COLLECTION } from '../private-events/ids';
	import { publishScopes, type Choice, type PageRef } from './page';
	import { isSystemFile, readFolder, type Folder } from './folder';
	import { ownPages, uploadPage } from './pages.remote';
	import PublicPage from './PublicPage.svelte';

	let {
		did,
		privateEvent = false,
		selection = $bindable()
	}: { did: string; privateEvent?: boolean; selection: PageRef | null } = $props();
	let open = $state(false);
	let preview = $state(false);
	let unavailable = $state(false);
	let choices = $state<Choice[]>([]);
	let cursor = $state<string>();
	let allowed = $state(false);
	let busy = $state(false);
	let message = $state('');
	let folder = $state.raw<Folder>();
	let skipped = $state(0);
	let picker: HTMLInputElement;
	const selected = $derived(
		choices.find((item) => item.uri === selection?.uri && item.cid === selection.cid)
	);
	async function load(more = false) {
		open = true;
		busy = true;
		message = '';
		folder = undefined;
		try {
			const result = await ownPages({ did, cursor: more ? cursor : undefined });
			choices = more ? [...choices, ...result.choices] : result.choices;
			cursor = result.cursor;
			allowed = result.allowed;
		} catch {
			message = 'Could not load your pages.';
		} finally {
			busy = false;
		}
	}
	function select(choice: Choice) {
		selection = { uri: choice.uri, cid: choice.cid };
		open = false;
		folder = undefined;
	}
	async function chooseFolder() {
		if (!picker.files?.length) return;
		busy = true;
		folder = undefined;
		message = '';
		try {
			skipped = [...picker.files].filter(isSystemFile).length;
			folder = await readFolder(picker.files);
		} catch (e) {
			message = e instanceof Error ? e.message : 'Could not open this folder.';
		} finally {
			picker.value = '';
			busy = false;
		}
	}
	async function publish() {
		if (!folder || busy) return;
		busy = true;
		try {
			const choice = await uploadPage({ did, ...folder });
			choices = [choice, ...choices];
			if (open) select(choice);
		} catch {
			message = 'Page not published. Check your files and permissions.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="flex flex-wrap items-center gap-2">
	{#if selection}
		<span class="truncate text-sm">{selected?.name ?? selection.uri.split('/').pop()}</span>
		<Button
			size="sm"
			variant="secondary"
			onclick={() => {
				unavailable = false;
				preview = true;
			}}>Preview</Button
		>
	{/if}
	<Button size="sm" variant="secondary" disabled={busy} onclick={() => load()}
		>{selection ? 'Replace' : 'Custom page'}</Button
	>
	{#if selection}
		<Button size="sm" variant="ghost" onclick={() => (selection = null)}>Remove</Button>
	{/if}
</div>
<Modal bind:open title="Custom page">
	{#if privateEvent}<p class="mb-3 text-sm">
			Uploaded files are public. Use only code you trust: it can see and share private event details
			and each viewer’s own RSVP.
		</p>{/if}
	{#if busy}<p role="status">Working…</p>
	{:else if folder}
		<p>
			Publish {folder.name}? All {folder.files.length} files will be public. Leave out personal details.
		</p>
		<ul class="my-3 max-h-40 overflow-auto text-sm">
			{#each folder.files as file (file.path)}<li>{file.path}</li>{/each}
		</ul>
		{#if skipped}<p class="mb-3 text-sm">
				Skipped {skipped} system {skipped === 1 ? 'file' : 'files'}.
			</p>{/if}
		<Button onclick={publish}>Publish and use</Button>
		<Button variant="ghost" onclick={() => (folder = undefined)}>Cancel</Button>
	{:else}
		{#each choices as item (item)}
			<button
				type="button"
				class="hover:bg-base-100 dark:hover:bg-base-800 block w-full rounded-md p-2 text-left"
				onclick={() => select(item)}>{item.name}</button
			>
		{:else}
			{#if !message}<p class="text-sm">No pages yet.</p>{/if}
		{/each}
		{#if cursor}<Button variant="ghost" onclick={() => load(true)}>Load more</Button>{/if}
		<div class="mt-4">
			{#if allowed}
				<Button variant="secondary" onclick={() => picker.click()}>Upload folder</Button>
			{:else}
				<p class="mb-2 text-sm">
					To upload a folder, allow publishing first. This leaves the editor and discards unsaved
					changes.
				</p>
				<Button
					variant="secondary"
					onclick={() =>
						requestPermissions(publishScopes).catch(
							() => (message = 'Could not request permission.')
						)}>Allow publishing</Button
				>
			{/if}
		</div>
	{/if}
	<input type="file" hidden webkitdirectory multiple bind:this={picker} onchange={chooseFolder} />
	{#if message}<p role="alert" class="mt-2 text-sm">{message}</p>{/if}
</Modal>
<Modal bind:open={preview} title="Preview with sample details">
	{#if unavailable}
		<p role="status">Preview unavailable. The event will use the standard view.</p>
	{:else if preview && selection}
		<PublicPage
			{did}
			{selection}
			event={{ uri: `at://${did}/${EVENT_COLLECTION}/preview`, cid: selection.cid }}
			value={{
				$type: EVENT_COLLECTION,
				name: 'Garden party',
				startsAt: '2030-07-12T18:00:00Z',
				description: 'An evening in the garden.'
			}}
			initial={null}
			totals={{ going: 12, interested: 3 }}
			onfailure={() => (unavailable = true)}
			onexit={() => (preview = false)}
		/>
	{/if}
</Modal>
