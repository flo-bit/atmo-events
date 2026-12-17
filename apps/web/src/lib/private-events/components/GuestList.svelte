<script lang="ts">
	import { Avatar, Button, Input } from '@atmo-dev/kit';
	import { invalidateAll } from '$app/navigation';
	import { ANSWER_WORDS } from '../ids';
	import { addGuest, removeGuest } from '../private-events.remote';
	import type { Guest } from '../server/events';
	import type { InviteLinkInfo } from '../server/invite-store';
	import InviteLinks from './InviteLinks.svelte';
	import GuestResponseSettings from './GuestResponseSettings.svelte';
	import { guestResponsesAllowed } from '../guest-responses';

	let {
		hostDid,
		rkey,
		guests,
		capped = false,
		custom = false,
		inviteLinks = null
	}: {
		hostDid: string | null;
		rkey: string;
		guests: Guest[];
		capped?: boolean;
		custom?: boolean;
		/** The host's links that still work; null when they couldn't be read. */
		inviteLinks?: InviteLinkInfo[] | null;
	} = $props();

	let handle = $state('');
	let busy = $state(false);
	let failure: string | null = $state(null);

	function answerWords(guest: Guest): string {
		if (guest.answer) return ANSWER_WORDS[guest.answer];
		return guest.answerUnread ? "Their answer couldn't be read" : "Added, hasn't answered";
	}

	function refusal(e: unknown): string {
		const message = (e as { body?: { message?: unknown } } | null)?.body?.message;
		return typeof message === 'string' ? message : 'That did not work. Try again.';
	}

	/** One change at a time. The page's data is read again after it, and a refusal shows here. */
	async function change(run: () => Promise<unknown>) {
		busy = true;
		failure = null;
		try {
			await run();
			await invalidateAll();
		} catch (e) {
			failure = refusal(e);
		} finally {
			busy = false;
		}
	}

	function add(event: SubmitEvent) {
		event.preventDefault();
		return change(async () => {
			await addGuest({ rkey, handleOrDid: handle });
			handle = '';
		});
	}

	const remove = (did: string) => change(() => removeGuest({ rkey, did }));
</script>

<section data-testid="guest-list">
	<h2 class="text-base-600 dark:text-base-400 mb-3 text-xs font-semibold tracking-wider uppercase">
		Guests
	</h2>
	<p class="text-base-600 dark:text-base-400 text-sm">
		Anyone with an invite link can see this event and joins by answering with an account. Revoking a
		link keeps the people who already joined.
	</p>
	<InviteLinks {rkey} links={inviteLinks} {custom} />
	{#if hostDid && guestResponsesAllowed(hostDid)}
		{#key rkey}<GuestResponseSettings {hostDid} {rkey} />{/key}
	{/if}
	<form class="mt-3 flex gap-2" onsubmit={add}>
		<Input
			name="guest-handle"
			aria-label="Guest's handle"
			placeholder="alice.bsky.social"
			autocomplete="off"
			bind:value={handle}
		/>
		<Button type="submit" size="sm" disabled={busy || handle.trim().length < 3}>Add</Button>
	</form>
	{#if failure}<p role="alert" class="text-base-950 dark:text-base-50 mt-2 text-sm">
			{failure}
		</p>{/if}
	{#if guests.length === 0}
		<p class="text-base-600 dark:text-base-400 mt-3 text-sm">No guests yet.</p>
	{:else}
		<ul class="mt-3 space-y-2">
			{#each guests as guest (guest.did)}
				<li class="flex items-center justify-between gap-2 text-sm" data-guest={guest.did}>
					<span class="flex min-w-0 items-center gap-2">
						<!-- The name is written beside it, so a screen reader shouldn't hear it twice. -->
						<Avatar src={guest.avatar} name={guest.name} size={28} aria-hidden="true" />
						<span class="min-w-0">
							<span class="text-base-900 dark:text-base-50 block truncate font-medium"
								>{guest.name}</span
							>
							<!-- The handle says exactly who was added, so it stays under a public name. -->
							{#if guest.handle && guest.handle !== guest.name}
								<span class="text-base-600 dark:text-base-400 block truncate text-xs"
									>{guest.handle}</span
								>
							{/if}
							<span class="text-base-600 dark:text-base-400 block text-xs"
								>{answerWords(guest)}</span
							>
						</span>
					</span>
					<Button size="sm" variant="ghost" disabled={busy} onclick={() => remove(guest.did)}
						>Remove</Button
					>
				</li>
			{/each}
		</ul>
	{/if}
	{#if capped}
		<p class="text-base-600 dark:text-base-400 mt-2 text-sm" role="status">
			There may be more guests than these.
		</p>
	{/if}
</section>
