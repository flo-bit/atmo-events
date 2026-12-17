<script lang="ts">
	import { onMount } from 'svelte';
	import { Button, Input } from '@atmo-dev/kit';
	import { ANSWER_WORDS, RSVP_STATUSES, type RsvpStatus } from '../ids';
	import type { GuestAction, GuestOffer, GuestReply } from '../guest-responses';
	import { respondAsGuest } from '../guest-responses.remote';

	let {
		id,
		secret,
		offer,
		management,
		onback,
		onsubmit
	}: {
		id: string;
		secret: string | null;
		offer: GuestOffer;
		management?: 'existing' | 'cancel-only';
		onback?: () => void;
		onsubmit?: () => void;
	} = $props();
	let name = $state('');
	let status = $state<RsvpStatus>('going');
	let saved = $state<GuestReply | null>(null);
	let busy = $state(false);
	let editing = $state(false);
	let checked = $state(false);
	let notice = $state('');
	let failure = $state('');

	onMount(() => {
		if (!onback) return;
		if (offer.hasReceipt) void send({ action: 'read' });
		else editing = true;
	});

	function focusName(form: HTMLFormElement) {
		if (onback) form.querySelector('input')?.focus();
	}

	function focusStatus(message: HTMLElement) {
		if (onback) message.focus();
	}

	async function send(reply: GuestAction) {
		if (busy) return;
		busy = true;
		failure = notice = '';
		try {
			if (reply.action === 'save') onsubmit?.();
			const answer = await respondAsGuest({ id, secret, cid: offer.cid, reply });
			if (answer.state !== 'ok') {
				failure =
					answer.state === 'busy'
						? 'Too many tries. Wait a minute.'
						: answer.state === 'host-away'
							? 'The host needs to sign in again.'
							: answer.state === 'reply-permission'
								? 'RSVPs by name are paused until the host updates private event permissions.'
								: 'Couldn’t update your RSVP. Reopen the invitation and try again.';
				return;
			}
			checked = true;
			saved = answer.reply;
			name = saved?.name ?? '';
			status = saved?.status ?? 'going';
			editing = reply.action === 'read' && !saved && !management;
			if (management && !saved) notice = 'No RSVP found.';
			if (reply.action === 'cancel') notice = 'RSVP cancelled.';
		} catch {
			failure = 'Couldn’t update your RSVP. Try again.';
		} finally {
			busy = false;
		}
	}
</script>

<div class="mt-3 space-y-2 text-sm">
	{#if editing}
		<form
			use:focusName
			class="space-y-4"
			onsubmit={(e) => {
				e.preventDefault();
				void send({ action: 'save', name, status });
			}}
		>
			<Input
				aria-label="Your name"
				placeholder="Your name"
				maxlength={80}
				required
				bind:value={name}
			/>
			<div class="flex flex-wrap justify-between gap-2">
				{#each RSVP_STATUSES as option (option)}
					<label class="flex min-h-9 cursor-pointer items-center gap-1.5"
						><input
							class="accent-accent-600"
							type="radio"
							bind:group={status}
							value={option}
						/>{ANSWER_WORDS[option]}</label
					>
				{/each}
			</div>
			<p class="text-base-600 dark:text-base-400">
				Space members can read your name and response, including “Not going”. Use this browser and a
				valid invite link to change or cancel.
			</p>
			<div class="flex gap-2">
				<Button
					class={onback ? 'flex-1' : ''}
					size={onback ? 'md' : 'sm'}
					type="submit"
					disabled={busy || !name.trim()}>Save RSVP</Button
				>
				<Button
					size={onback ? 'md' : 'sm'}
					type="button"
					variant="ghost"
					disabled={busy}
					onclick={() => {
						if (!saved && onback) return onback();
						editing = false;
						failure = '';
					}}>Back</Button
				>
			</div>
		</form>
	{:else if saved}
		<p
			role="status"
			use:focusStatus
			tabindex="-1"
			class="mb-4 text-base font-medium wrap-anywhere outline-none"
		>
			RSVP saved for <bdi>{saved.name}</bdi>: {ANSWER_WORDS[saved.status]}
		</p>
		{#if management !== 'cancel-only'}
			<Button
				size="sm"
				variant="secondary"
				disabled={busy}
				onclick={() => {
					name = saved?.name ?? '';
					status = saved?.status ?? 'going';
					editing = true;
				}}>Change</Button
			>
		{/if}
		<Button size="sm" variant="ghost" disabled={busy} onclick={() => send({ action: 'cancel' })}
			>Cancel RSVP</Button
		>
	{:else if offer.hasReceipt && !checked}
		{#if onback && busy}
			<p role="status">Loading your RSVP…</p>
		{:else}
			<Button size="sm" variant="secondary" disabled={busy} onclick={() => send({ action: 'read' })}
				>{onback ? 'Try again' : 'Manage my RSVP'}</Button
			>
		{/if}
	{:else if onback}
		{#if notice}<p
				role="status"
				use:focusStatus
				tabindex="-1"
				class="mb-4 text-base font-medium outline-none"
			>
				{notice}
			</p>{/if}
		<Button variant="secondary" onclick={onback}>Back</Button>
	{:else if !management}
		<Button
			size="sm"
			variant="secondary"
			onclick={() => {
				editing = true;
				notice = '';
			}}>RSVP with a name</Button
		>
	{/if}
	{#if notice && !onback}<p role="status">{notice}</p>{/if}
	{#if failure}<p role="alert">{failure}</p>{/if}
</div>
