<script lang="ts">
	import { onMount } from 'svelte';
	import { Button, Checkbox } from '@atmo-dev/kit';
	import { requestPermissions } from '@svelte-atproto/oauth/client';
	import { manageGuestReplies } from '../guest-responses.remote';
	import { HOST_SCOPES } from '../scopes';
	import type { HostReplies } from '../guest-responses';

	let {
		rkey,
		data = $bindable(),
		busy = $bindable(false)
	}: { rkey: string; data?: HostReplies; busy?: boolean } = $props();
	export function remove(key: string) {
		return run('remove', key);
	}
	let failure = $state(false);
	async function run(action: 'list' | 'enable' | 'disable' | 'grant' | 'remove', key?: string) {
		busy = true;
		failure = false;
		try {
			if (action === 'grant') {
				await requestPermissions([...HOST_SCOPES], { returnTo: location.pathname });
				action = 'list';
			}
			data = await manageGuestReplies(
				action === 'remove' ? { action, rkey, key: key! } : { action, rkey }
			);
		} catch {
			// A failed removal may have reached the server, or access may have changed.
			// Only show names again after a successful, newly authorized read.
			data = undefined;
			if (action === 'remove') {
				data = await manageGuestReplies({ action: 'list', rkey }).catch(() => undefined);
			}
			failure = true;
		} finally {
			busy = false;
		}
	}
	onMount(() => {
		void run('list');
	});
</script>

<div class="mt-3 space-y-2 text-sm">
	{#if data}
		<label class="flex items-center gap-2 font-medium">
			<Checkbox
				checked={data.enabled}
				disabled={busy || (!data.granted && !data.enabled)}
				aria-describedby="name-rsvp-privacy"
				onchange={(event) => run(event.currentTarget.checked ? 'enable' : 'disable')}
			/>
			Allow RSVPs by name
		</label>
		<p id="name-rsvp-privacy" class="text-base-600 dark:text-base-400">
			No account needed. Names are unverified. Space members can see names and replies, including
			“Not going”. Re-enable after event or design edits.
		</p>
		{#if !data.granted}
			{#if data.enabled}
				<p role="status">
					RSVPs by name are paused. Update private event permissions to resume them.
				</p>
			{/if}
			<Button size="sm" variant="secondary" disabled={busy} onclick={() => run('grant')}
				>Update private event permissions</Button
			>
		{/if}
	{:else if busy}
		<p role="status">Loading RSVPs by name…</p>
	{/if}
	{#if failure}
		<p role="alert">Couldn’t update guest replies.</p>
		<Button size="sm" variant="ghost" disabled={busy} onclick={() => run('list')}>Try again</Button>
	{/if}
</div>
