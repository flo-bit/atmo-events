<script lang="ts">
	import { Button, Input } from '@atmo-dev/kit';
	import { ANSWER_WORDS, RSVP_STATUSES, type RsvpStatus } from '../ids';
	import type { GuestAction, GuestOffer, GuestReply } from '../guest-responses';
	import { respondAsGuest } from '../guest-responses.remote';

	let { id, secret, offer }: { id: string; secret: string | null; offer: GuestOffer } = $props();
	let name = $state('');
	let status = $state<RsvpStatus>('going');
	let saved = $state<GuestReply | null>(null);
	let busy = $state(false);
	let editing = $state(false);
	let checked = $state(false);
	let notice = $state('');
	let failure = $state('');

	async function send(reply: GuestAction) {
		if (busy) return;
		busy = true;
		failure = notice = '';
		try {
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
			editing = reply.action === 'read' && !saved;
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
			class="space-y-2"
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
			<div class="flex flex-wrap gap-3">
				{#each RSVP_STATUSES as option (option)}
					<label class="flex items-center gap-1"
						><input type="radio" bind:group={status} value={option} />{ANSWER_WORDS[option]}</label
					>
				{/each}
			</div>
			<p>
				Space members can read your name and response, including “Not going”. Use this browser and a
				valid invite link to change or cancel.
			</p>
			<Button size="sm" type="submit" disabled={busy || !name.trim()}>Save RSVP</Button>
			<Button
				size="sm"
				type="button"
				variant="ghost"
				disabled={busy}
				onclick={() => {
					editing = false;
					failure = '';
				}}>Back</Button
			>
		</form>
	{:else if saved}
		<p role="status">RSVP saved for <bdi>{saved.name}</bdi>: {ANSWER_WORDS[saved.status]}</p>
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
		<Button size="sm" variant="ghost" disabled={busy} onclick={() => send({ action: 'cancel' })}
			>Cancel RSVP</Button
		>
	{:else if offer.hasReceipt && !checked}
		<Button size="sm" variant="secondary" disabled={busy} onclick={() => send({ action: 'read' })}
			>Manage my RSVP</Button
		>
	{:else}
		<Button
			size="sm"
			variant="secondary"
			onclick={() => {
				editing = true;
				notice = '';
			}}>RSVP with a name</Button
		>
	{/if}
	{#if notice}<p role="status">{notice}</p>{/if}
	{#if failure}<p role="alert">{failure}</p>{/if}
</div>
