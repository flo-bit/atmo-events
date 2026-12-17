<script lang="ts">
	import { onDestroy } from 'svelte';
	import { Button, Checkbox, Input, Modal } from '@atmo-dev/kit';
	import type { EventImportPrefill } from '#lib/import-event.js';
	import {
		coverFile,
		toEditorPrefill,
		type ImportState,
		type ImportTarget
	} from '#lib/import-event-prefill.js';

	let {
		open = $bindable(false),
		target,
		account
	}: {
		open?: boolean;
		/** The editor to fill in, read when it is needed: it is a new one after a change of account. */
		target: () => ImportTarget | undefined;
		/** The signed-in account. An import started for one is never applied for another. */
		account: string | undefined;
	} = $props();

	// When the editor won't take an import, e.g. while it saves or asks something, or after
	// another tab kept a newer draft. What the host wrote stays; nothing here says to reload.
	const NOT_NOW =
		'Your event can’t be replaced right now. What you wrote is kept. Close this, check your event, then try again.';

	const id = $props.id();
	let url = $state('');
	let allowAtmoRsvps = $state(true);
	let importing = $state(false);
	let importError: string | null = $state(null);
	// What the editor said when the dialog opened, so the warning is the one the host saw.
	let importState = $state<ImportState>('empty');

	// Each request gets a number; only the latest, in a dialog still open for the same account,
	// is applied. Closing it, another request, a change of account or leaving the page all
	// make the one under way stale.
	let request = 0;
	let controller: AbortController | null = null;

	function cancel() {
		request++;
		controller?.abort();
		controller = null;
		importing = false;
	}

	function reset() {
		cancel();
		url = '';
		allowAtmoRsvps = true;
		importError = null;
		importState = 'empty';
	}

	let wasOpen = false;
	$effect(() => {
		if (open && !wasOpen) {
			importState = target()?.getImportState() ?? 'blocked';
			importError = null;
		}
		if (!open && wasOpen) reset();
		wasOpen = open;
	});

	// Another account: what was asked for is not theirs.
	let openedFor: string | undefined;
	$effect(() => {
		if (open && openedFor === undefined) openedFor = account ?? '';
		else if (!open) openedFor = undefined;
		else if (openedFor !== (account ?? '')) open = false;
	});

	onDestroy(cancel);

	async function submit(e: Event) {
		e.preventDefault();
		const link = url.trim();
		if (importing || !link) return;
		cancel();
		const mine = ++request;
		const forAccount = account;
		// Only a replacement the host was warned about and still asked for.
		const allowReplace = importState === 'replace';
		const rsvps = allowAtmoRsvps;
		const current = () => mine === request && open && account === forAccount;
		const abort = new AbortController();
		controller = abort;
		importing = true;
		importError = null;
		try {
			const res = await fetch('/api/import-event', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ url: link }),
				signal: abort.signal
			});
			if (!current()) return;
			if (!res.ok) {
				const data = (await res.json().catch(() => null)) as { error?: string } | null;
				if (!current()) return;
				importError = data?.error ?? `Import failed (HTTP ${res.status}).`;
				return;
			}
			const imported = (await res.json()) as EventImportPrefill;
			if (!current()) return;
			const thumbnailFile = await coverFile(imported.imageDataUrl);
			if (!current()) return;

			const editor = target();
			const prefill = toEditorPrefill(imported, { allowAtmoRsvps: rsvps, thumbnailFile });
			// The editor checks again itself, and does nothing unless it may. What it says after,
			// it says of the form as it is now.
			if (!editor?.importEvent(prefill, allowReplace)) {
				const now = editor?.getImportState() ?? 'blocked';
				if (now === 'replace' && !allowReplace) {
					// Something was written since the dialog opened: warn first.
					importState = 'replace';
					importError = 'Your event has changed. Import again to replace it.';
				} else {
					importError = NOT_NOW;
				}
				return;
			}
			open = false;
		} catch (err) {
			if (!current()) return;
			console.error('import-event request failed:', err);
			importError = 'Could not reach the import service.';
		} finally {
			if (mine === request) {
				importing = false;
				controller = null;
			}
		}
	}
</script>

<Modal
	bind:open
	title="Import event"
	description="Import the details, then review before publishing."
	class="max-w-md [&>header]:mb-4"
>
	<form class="space-y-6" onsubmit={submit} aria-busy={importing}>
		<div class="space-y-2">
			<label for={`${id}-url`} class="text-base-950 dark:text-base-50 block text-sm font-medium"
				>Event link</label
			>
			<Input
				id={`${id}-url`}
				type="url"
				placeholder="https://lu.ma/..."
				bind:value={url}
				required
				disabled={importing}
				data-autofocus
				aria-describedby={`${id}-platforms`}
				class="w-full"
			/>
			<p id={`${id}-platforms`} class="text-base-600 dark:text-base-400 text-xs leading-relaxed">
				Works with Luma, Meetup, Eventbrite, Partiful, guild.host, and Resident Advisor.
			</p>
		</div>

		<label class="flex cursor-pointer items-start gap-3">
			<Checkbox bind:checked={allowAtmoRsvps} disabled={importing} class="mt-0.5" />
			<span>
				<span class="text-base-950 dark:text-base-50 block text-sm font-medium"
					>Also accept RSVPs on atmo</span
				>
				<span class="text-base-600 dark:text-base-400 mt-1 block text-xs leading-relaxed">
					Turn off to send guests to the original event to RSVP.
				</span>
			</span>
		</label>

		{#if importState === 'replace'}
			<p class="text-base-950 dark:text-base-50 text-sm">
				This replaces what you’ve written so far.
			</p>
		{/if}

		{#if importError}
			<p role="alert" class="text-sm text-red-600 dark:text-red-400">{importError}</p>
		{/if}

		<div class="flex items-center justify-end gap-3">
			<Button type="button" variant="ghost" onclick={() => (open = false)}>Cancel</Button>
			<Button type="submit" loading={importing} disabled={!url.trim()}>
				{#if importing}Importing…{:else if importState === 'replace'}Replace event details{:else}Import
					event{/if}
			</Button>
		</div>
	</form>
</Modal>
