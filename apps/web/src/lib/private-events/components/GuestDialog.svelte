<script lang="ts">
	import { Button, Modal } from '@atmo-dev/kit';
	import { onMount, untrack } from 'svelte';
	import LoginModal, { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import { privatePresentation, type PrivatePresentation } from '#lib/event-pages/private.js';
	import { openInvite } from '../invites.remote';
	import type { GuestOffer } from '../guest-responses';
	import GuestResponse from './GuestResponse.svelte';

	let {
		id,
		secret,
		title,
		presentation,
		initial,
		possibleReceipt,
		onsubmit,
		ondismiss,
		onfallback
	}: {
		id: string;
		secret: string | null;
		title: string;
		presentation: PrivatePresentation | null;
		initial?: GuestOffer;
		possibleReceipt: boolean;
		onsubmit: () => void;
		ondismiss: () => void;
		onfallback: () => void;
	} = $props();
	let offer = $state(untrack(() => (presentation ? undefined : initial)));
	let step = $state<'choose' | 'name' | 'login'>('choose');
	let error = $state('');
	let retry = $state(false);
	let closed = false;

	// A playable invitation deliberately has no receipt hint. Verify pending proof just
	// as the native handoff would, without replacing the event under the running player.
	async function verify() {
		if (!presentation) return;
		error = '';
		retry = false;
		const found = await openInvite({ id, secret: null }).catch(() => null);
		if (closed) return;
		if (!found || found.state === 'unavailable' || found.state === 'busy') {
			error =
				found?.state === 'busy' ? 'Too many tries. Wait a minute.' : 'Couldn’t load RSVP options.';
			retry = true;
			return;
		}
		if (found.state !== 'event') {
			error =
				'Reopen your invitation to RSVP. If the link no longer works, ask the host for a new one.';
			return;
		}
		const fresh = privatePresentation(found.eventData, found.actorDid, found.rkey);
		if (
			!fresh ||
			fresh.event.uri !== presentation.event.uri ||
			fresh.event.cid !== presentation.event.cid ||
			fresh.selection.uri !== presentation.selection.uri ||
			fresh.selection.cid !== presentation.selection.cid
		) {
			error = 'This event has changed. Reopen your invitation to RSVP.';
			return;
		}
		if (found.granted !== null || !found.guestOffer || found.guestOffer.cid !== fresh.event.cid) {
			onfallback();
			return;
		}
		offer = found.guestOffer;
	}
	onMount(() => {
		void verify();
		return () => {
			closed = true;
		};
	});
	function login() {
		if (presentation) step = 'login';
		else {
			ondismiss();
			atProtoLoginModalState.show();
		}
	}
</script>

{#if step === 'login'}
	<LoginModal {ondismiss} />
{:else}
	<Modal
		bind:open={
			() => true,
			(open) => {
				if (!open) ondismiss();
			}
		}
		title="RSVP"
		description={title}
		class="max-w-sm"
	>
		{#if error}
			<p role="alert" class="text-sm">{error}</p>
			{#if retry}<Button class="mt-4" onclick={verify}>Try again</Button>{/if}
		{:else if !offer}
			<p role="status" class="text-sm">Checking invitation…</p>
		{:else if step === 'choose'}
			<div class="grid gap-3">
				<Button onclick={login}>Sign in to RSVP</Button>
				<Button variant="secondary" onclick={() => (step = 'name')}>RSVP with name only</Button>
				<p class="text-base-600 dark:text-base-400 text-sm">
					Only an RSVP with your account adds you to the guest list.
				</p>
			</div>
		{:else}
			<GuestResponse
				{id}
				{secret}
				offer={{ ...offer, hasReceipt: offer.hasReceipt || possibleReceipt }}
				{onsubmit}
				onback={() => (step = 'choose')}
			/>
		{/if}
	</Modal>
{/if}
