<script lang="ts">
	import { onMount } from 'svelte';
	import { Button } from '@atmo-dev/kit';
	import { requestPermissions } from '@svelte-atproto/oauth/client';
	import { manageGuestReplies } from '../guest-responses.remote';
	import { hostScopes } from '../scopes';
	import { ANSWER_WORDS } from '../ids';
	import type { HostReplies } from '../guest-responses';

	let { rkey, hostDid }: { rkey: string; hostDid: string } = $props();
	let data = $state<HostReplies>();
	let busy = $state(false);
	let failure = $state(false);
	async function run(action: 'list' | 'enable' | 'disable' | 'grant' | 'remove', key?: string) {
		busy = true;
		failure = false;
		try {
			if (action === 'grant') {
				await requestPermissions([...hostScopes(hostDid)], { returnTo: location.pathname });
				action = 'list';
			}
			data = await manageGuestReplies(
				action === 'remove' ? { action, rkey, key: key! } : { action, rkey }
			);
		} catch {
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
		<p>
			Anyone with a link can RSVP by name without joining. Space members can read names and
			responses, including “Not going”. Editing the event turns this off.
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
		{#if data.granted && (data.enabled || data.replies.length)}
			<p class="font-medium">Unverified replies ({data.replies.length})</p>
			<ul>
				{#each data.replies as reply (reply.key)}
					<li class="flex items-center justify-between gap-2">
						<span class="min-w-0 break-words"
							><bdi>{reply.name}</bdi> · {ANSWER_WORDS[reply.status]}</span
						>
						<Button
							size="sm"
							variant="ghost"
							disabled={busy}
							onclick={() => run('remove', reply.key)}>Remove</Button
						>
					</li>
				{/each}
			</ul>
		{/if}
	{/if}
	{#if failure}
		<p role="alert">Couldn’t update guest replies.</p>
		<Button size="sm" variant="ghost" disabled={busy} onclick={() => run('list')}>Try again</Button>
	{/if}
</div>
