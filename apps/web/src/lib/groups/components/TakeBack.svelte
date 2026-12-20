<script lang="ts">
	import { Button } from '@atmo-dev/kit';
	import { cancelMembersOnlyRsvp } from '#lib/groups/members-only.remote.js';
	import type { MembersOnlyEventPageData } from '#lib/groups/server/event-page.js';

	// What a members-only event's not-found page shows someone who still has an RSVP of their own to
	// it: the same words, and the one thing they may do. Nothing of the event or the group.
	let { data }: { data: Extract<MembersOnlyEventPageData, { view: 'take-back' }> } = $props();

	let working = $state(false);
	let removed = $state(false);
	let refusal: string | null = $state(null);

	async function takeBack() {
		working = true;
		refusal = null;
		try {
			await cancelMembersOnlyRsvp({
				groupDid: data.groupDid,
				rkey: data.rkey,
				...(data.author === data.groupDid ? {} : { author: data.author }),
				viewerDid: data.did
			});
			removed = true;
		} catch (e) {
			const said = (e as { body?: { message?: unknown } } | null)?.body?.message;
			refusal = typeof said === 'string' ? said : "That didn't go through.";
		}
		working = false;
	}
</script>

<div class="mx-auto max-w-3xl px-6 py-8 sm:py-12" data-testid="take-back">
	<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Event not found</h1>
	<p class="text-base-600 dark:text-base-400 mt-2">
		If this is a members-only event, sign in as a member to see it.
	</p>
	{#if removed}
		<p class="text-base-900 dark:text-base-50 mt-6" role="status">
			No RSVP of yours to it remains.
		</p>
	{:else}
		<p class="text-base-600 dark:text-base-400 mt-6">
			You have an RSVP to it, saved in your own account.
		</p>
		<Button class="mt-4" disabled={working} onclick={takeBack}>Remove your RSVP</Button>
		{#if refusal}
			<p role="alert" class="text-base-950 dark:text-base-50 mt-3 text-sm">{refusal}</p>
		{/if}
	{/if}
</div>
