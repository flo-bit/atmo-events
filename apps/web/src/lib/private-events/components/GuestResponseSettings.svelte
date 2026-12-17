<script lang="ts">
	import { onMount } from 'svelte';
	import { Button } from '@atmo-dev/kit';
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
			data = undefined;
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
		<p class="text-base-600 dark:text-base-400">
			Allow anyone with a link to RSVP without an account. Space members can read names and
			responses, including “Not going”. After editing the event or invitation design, enable this
			again.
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
		{:else if !data.enabled}
			<Button size="sm" variant="secondary" disabled={busy} onclick={() => run('enable')}
				>Enable RSVPs by name</Button
			>
		{/if}
		{#if data.enabled}
			<Button size="sm" variant="secondary" disabled={busy} onclick={() => run('disable')}
				>Disable RSVPs by name</Button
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
