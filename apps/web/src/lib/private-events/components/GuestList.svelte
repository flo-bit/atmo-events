<script lang="ts">
	import { ActorSearchField, Button, Input, createActorSearch } from '@atmo-dev/kit';
	import { invalidateAll } from '$app/navigation';
	import { ANSWER_WORDS } from '../ids';
	import { resolve } from '$app/paths';
	import { addGuest, removeGuest } from '../private-events.remote';
	import type { loadGuestsPage } from '../server/event-page';
	import { guestResponsesAllowed, type HostReplies } from '../guest-responses';
	import InviteLinks from './InviteLinks.svelte';
	import GuestResponseSettings from './GuestResponseSettings.svelte';
	import GuestIdentity from './GuestIdentity.svelte';

	let { data }: { data: Awaited<ReturnType<typeof loadGuestsPage>> } = $props();
	const searchActors = createActorSearch();
	let handle = $state('');
	let search = $state('');
	let status = $state('');
	let busy = $state(false);
	let failure = $state('');
	let settings = $state<GuestResponseSettings>();
	let replies = $state<HostReplies>();
	let allowNames = $derived(guestResponsesAllowed(data.actorDid));
	let awaitingReplies = $derived(allowNames && !replies);
	let partial = $derived(data.guestsCapped || data.answersUnread || replies?.granted === false);
	const labels = { ...ANSWER_WORDS, invited: 'Invited', unread: 'Answer unavailable' };
	let rows = $derived([
		...data.guests.map((account) => ({
			key: account.did,
			account,
			name: account.name,
			status: account.answer ?? (account.answerUnread ? ('unread' as const) : ('invited' as const))
		})),
		...(replies?.replies ?? []).map(({ key, name, status }) => ({
			key,
			name,
			status,
			account: undefined
		}))
	]);
	let query = $derived(search.trim().toLowerCase().replace(/^@/, ''));
	let visible = $derived(
		rows.filter((row) => {
			return (
				(!status || row.status === status) &&
				[row.name, row.account?.handle, row.account?.did].some((value) =>
					value?.toLowerCase().includes(query)
				)
			);
		})
	);

	async function change(run: () => Promise<unknown>) {
		if (busy) return;
		busy = true;
		failure = '';
		try {
			await run();
			await invalidateAll();
		} catch (e) {
			const message = (e as { body?: { message?: unknown } } | null)?.body?.message;
			failure = typeof message === 'string' ? message : 'That did not work. Try again.';
		} finally {
			busy = false;
		}
	}

	function add(event: SubmitEvent) {
		event.preventDefault();
		if (handle.trim().length < 3) return;
		return change(async () => {
			await addGuest({ rkey: data.rkey, handleOrDid: handle.trim() });
			handle = search = status = '';
		});
	}
</script>

<div class="mx-auto max-w-2xl px-5 py-8 sm:py-12" data-testid="guest-list">
	<a
		href={resolve('/(app)/p/[actor]/private/[rkey]', { actor: data.actorDid, rkey: data.rkey })}
		class="text-base-600 dark:text-base-400 block truncate text-sm hover:underline"
		>← {data.eventName}</a
	>
	<h1 class="mt-2 mb-6 text-3xl font-bold">Guests</h1>
	<InviteLinks rkey={data.rkey} links={data.inviteLinks} custom={data.customInvitation} />
	{#if allowNames}
		<GuestResponseSettings bind:this={settings} rkey={data.rkey} bind:data={replies} bind:busy />
	{/if}
	<form class="mt-6" onsubmit={add}>
		<label for="invite-actor" class="mb-2 block text-sm font-medium">Invite by profile</label>
		<div class="flex items-start gap-2">
			<ActorSearchField
				class="flex-1"
				id="invite-actor"
				name="guest-handle"
				label="Guest's handle"
				placeholder="Handle or DID"
				bind:value={handle}
				{searchActors}
				disabled={busy}
			/>
			<Button type="submit" variant="secondary" disabled={busy || handle.trim().length < 3}
				>Invite</Button
			>
		</div>
	</form>
	{#if failure}<p role="alert" class="mt-2 text-sm">{failure}</p>{/if}
	<section class="border-base-200 dark:border-base-800 mt-8 border-t pt-6">
		<h2 class="mb-3 text-lg font-semibold">
			Guest list{#if !awaitingReplies}
				({rows.length}{partial ? '+' : ''}){/if}
		</h2>
		<div class="flex gap-2">
			<div class="min-w-0 flex-1">
				<Input
					aria-label="Search guests"
					type="search"
					placeholder="Search guests"
					bind:value={search}
				/>
			</div>
			<select
				aria-label="Filter by status"
				class="rounded-ui border-base-300 dark:border-base-700 max-w-1/2 border bg-transparent px-2 text-sm"
				bind:value={status}
			>
				<option value="">All statuses</option>
				{#each Object.entries(labels) as [key, label] (key)}
					<option value={key}>{label} ({rows.filter((row) => row.status === key).length})</option>
				{/each}
			</select>
		</div>
		{#if partial}<p class="text-base-600 dark:text-base-400 mt-3 text-sm" role="status">
				Some guests or answers may be missing.
			</p>{/if}
		{#if visible.length}
			<ul class="divide-base-200 dark:divide-base-800 mt-3 divide-y">
				{#each visible as row (row.key)}
					<li
						class="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 py-3 sm:grid-cols-[minmax(0,1fr)_auto_auto]"
						data-guest={row.account?.did}
					>
						<GuestIdentity name={row.name} account={row.account} />
						<span class="pl-12 text-xs sm:pl-0 sm:text-sm">{labels[row.status]}</span>
						<Button
							class="col-start-2 row-span-2 row-start-1 sm:col-start-3 sm:row-span-1"
							size="sm"
							variant="ghost"
							disabled={busy}
							onclick={() =>
								row.account
									? change(() => removeGuest({ rkey: data.rkey, did: row.key }))
									: settings?.remove(row.key)}
							>{row.account ? 'Remove access' : 'Remove reply'}</Button
						>
					</li>
				{/each}
			</ul>
		{:else if (!partial && !awaitingReplies) || rows.length}
			<p class="text-base-600 dark:text-base-400 mt-4 text-sm">
				{rows.length ? 'No matching guests.' : 'No guests yet.'}
			</p>
		{/if}
	</section>
</div>
