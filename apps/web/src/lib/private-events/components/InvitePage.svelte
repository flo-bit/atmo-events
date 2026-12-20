<script lang="ts">
	import MeetLink from '#lib/meet/MeetLink.svelte';
	import { Button } from '@atmo-dev/kit';
	import { EventView } from '@atmo-dev/kit/events';
	import { getContext, onMount } from 'svelte';
	import GuestDialog from './GuestDialog.svelte';
	import { privatePresentation } from '#lib/event-pages/private.js';
	import PrivatePage from '#lib/event-pages/PrivatePage.svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { createInAppAdapter, type EditorAdapter } from '#lib/components/editor/adapter.js';
	import { holdPrivateEmbeds } from '../embeds';
	import { privateEventPath, RSVP_COLLECTION, RSVP_STATUSES, type RsvpStatus } from '../ids';
	import { answerInvite, openInvite } from '../invites.remote';
	import { invitePictureUrl } from '../pictures';
	import { takeAsked, type PrivateEventAccess } from '../permissions-asked';
	import { GUEST_SCOPES } from '../scopes';
	import GuestResponse from './GuestResponse.svelte';
	import { externalRsvpOnly, guestResponsesAllowed } from '../guest-responses';
	import type { InviteProblem, InviteView } from '../server/invites';
	import PrivateEventAccessNotice from '#lib/components/SpacesAccessNotice.svelte';

	// What an invite link shows: the event, without its guest list, and a way to answer, which is
	// what puts someone on that list.
	let {
		id,
		spacesServer,
		custom = false
	}: {
		id: string;
		custom?: boolean;
		spacesServer: { url: string; host: string } | null;
	} = $props();
	holdPrivateEmbeds();
	type Problem = InviteProblem | 'no-fragment';
	let view: InviteView | { state: 'opening' | Problem } | { state: 'not-saved'; href: string } =
		$state({ state: 'opening' });
	const shell = getContext<{ viewport: boolean; fallback: () => void }>('event-shell');
	const presentation = $derived.by(() =>
		custom && shell?.viewport && view.state === 'event'
			? privatePresentation(view.eventData, view.actorDid, view.rkey)
			: null
	);
	$effect(() => {
		if (custom && shell?.viewport && view.state !== 'opening' && !presentation) shell.fallback();
	});
	// Match EventView's RSVP slot. A fast browser clock can hide the slot even
	// though the server still authorizes a guest to manage an existing response.
	const external = $derived.by(() => view.state === 'event' && externalRsvpOnly(view.eventData));
	const past = $derived.by(
		() =>
			view.state === 'event' &&
			!!view.eventData.endsAt &&
			Date.parse(view.eventData.endsAt) < Date.now()
	);
	const management = $derived(external ? 'cancel-only' : past ? 'existing' : undefined);
	const offer = $derived.by(() =>
		view.state === 'event' &&
		guestResponsesAllowed(view.actorDid) &&
		(!management || view.guestOffer?.hasReceipt) &&
		view.guestOffer?.cid === view.eventData.cid
			? view.guestOffer
			: undefined
	);
	const choose = $derived.by(
		() =>
			offer && !management && !user.isLoggedIn && view.state === 'event' && view.granted === null
	);
	// Re-check a possible write on re-entry, even if its response was lost.
	let possibleReceipt = $state(false);
	let prompt = $state.raw<{
		origin: HTMLElement | null;
		id: string;
		view: InviteView;
		presentation: typeof presentation;
	} | null>(null);
	function showDialog(origin: HTMLElement | null) {
		if (!prompt && view.state === 'event' && !user.isLoggedIn)
			prompt = { origin, id, view, presentation };
	}
	$effect(() => {
		if (
			prompt &&
			(prompt.id !== id ||
				prompt.view !== view ||
				prompt.presentation !== presentation ||
				user.isLoggedIn)
		)
			prompt = null;
	});
	function dismiss() {
		if (!prompt) return;
		const { origin } = prompt;
		prompt = null;
		// Wait for the modal to release the background, including the tile frame.
		requestAnimationFrame(() => {
			if (origin?.isConnected && !document.hidden && document.activeElement === document.body)
				origin.focus({ preventScroll: true });
		});
	}

	// Kit validates the gesture and owns the access request, not the dialog. End
	// the request immediately so tab switches and timeouts cannot erase a draft.
	async function request(signal: AbortSignal): Promise<'deferred'> {
		if (signal.aborted || prompt || !presentation || view.state !== 'event') return 'deferred';
		if (user.isLoggedIn || view.granted !== null || !guestResponsesAllowed(view.actorDid)) {
			nativeInvite();
			return 'deferred';
		}
		showDialog(document.querySelector<HTMLIFrameElement>('.event-viewport main iframe'));
		return 'deferred';
	}

	// The pending cookie now opens the native answer flow, including across OAuth.
	// Never forward the fragment to a new address or use a click as an answer.
	function nativeInvite() {
		location.replace(`/invite/${encodeURIComponent(id)}`);
	}

	/** For someone signed in: whether they were just asked for private events, from this page. Kept
	 *  in the tab, never in the address, where it would sit beside the link's id. */
	let access: PrivateEventAccess = $state('ask');
	/** The address's fragment. It never goes into an address again: only into a POST's body. */
	let secret: string | null = $state(null);

	/** To the event's own page, at the address the server made for it (`privateEventPath`). */
	function toEvent(href: string) {
		// eslint-disable-next-line svelte/no-navigation-without-resolve
		return goto(href, { replaceState: true, refreshAll: true });
	}

	async function open() {
		view = { state: 'opening' };
		let found: InviteView;
		try {
			found = await openInvite({
				id,
				secret,
				...(custom && shell?.viewport && { presentation: true })
			});
		} catch {
			view = { state: 'unavailable' };
			return;
		}
		if (found.state === 'member') {
			await toEvent(custom && shell?.viewport ? `${found.href}/page` : found.href);
			return;
		}
		// Without the fragment only this browser's own recent visit opens it.
		view = found.state === 'invalid' && secret === null ? { state: 'no-fragment' } : found;
	}

	onMount(() => {
		secret = location.hash.length > 1 ? location.hash.slice(1) : null;
		if (user.did) access = takeAsked(location.pathname, user.did);
		void open();
	});

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: false,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});

	function nothingElse(): never {
		throw new Error('an invite link writes only an RSVP');
	}

	/** The view's RSVP goes to the server with the link, which adds them and saves it. */
	let adapter: EditorAdapter = $derived({
		...createInAppAdapter({ viewer }),
		linkedRecords: undefined,
		features: { delete: false, recurring: false, images: false, visibility: false },
		async putRecord({ collection, record }) {
			if (collection !== RSVP_COLLECTION) nothingElse();
			const status = String(record.status).split('#')[1] as RsvpStatus;
			if (!RSVP_STATUSES.includes(status)) throw new Error(`unknown RSVP ${record.status}`);
			const subject = record.subject as { cid?: unknown } | undefined;
			const cid = typeof subject?.cid === 'string' ? subject.cid : null;
			const answer = await answerInvite({ id, secret, status, cid });
			// On the list now: the event's own page is theirs from here.
			if (answer.state === 'answered') {
				await toEvent(answer.href);
				return { uri: '' };
			}
			// Added, but not answered. Thrown, so the view never shows an answer that was not saved.
			if (answer.state === 'not-saved') {
				view = answer;
				throw new Error(answer.state);
			}
			// Trying again helps with these two, and the view says so.
			if (answer.state === 'unavailable' || answer.state === 'busy') {
				throw new Error(answer.state);
			}
			if (answer.state === 'signed-out' || answer.state === 'no-grant') {
				location.reload();
			} else {
				view = { state: answer.state };
			}
			throw new Error(answer.state);
		},
		deleteRecord: nothingElse,
		createRecord: nothingElse,
		uploadBlob: nothingElse,
		onSaved() {},
		// Never the index: it would publish who is going.
		async notifyUpdate() {}
	});

	const PROBLEMS: Record<Problem, string> = {
		invalid: "This invite link doesn't work. Ask the host for a new one.",
		'no-fragment': 'Open the invite link you were sent again.',
		'host-away': 'The host needs to sign in to atmo again before this link works. Let them know.',
		unavailable: "This couldn't be loaded just now. Try again shortly.",
		busy: 'Too many tries. Wait a minute, then try again.',
		gone: "This event isn't available anymore."
	};
	const RETRY: readonly string[] = ['unavailable', 'busy'];
</script>

<svelte:head>
	<meta name="robots" content="noindex, nofollow" />
	<meta name="referrer" content="no-referrer" />
</svelte:head>

{#if presentation}
	<PrivatePage {presentation} inviteId={id} onprompt={request} onexit={nativeInvite} />
{:else if view.state === 'event'}
	{@const granted = view.granted}
	{#snippet signedOutRsvp()}
		<Button class="w-full" onclick={(event) => showDialog(event.currentTarget)}>RSVP</Button>
	{/snippet}
	<EventView
		{...choose ? { signedOutRsvp } : {}}
		data={{
			eventData: granted === false ? { ...view.eventData, rsvpExpected: false } : view.eventData,
			description: view.description,
			actorDid: view.actorDid,
			rkey: view.rkey,
			hostProfile: view.hostProfile,
			// Never the guest list: it names other people.
			attendees: { going: [], interested: [], goingCount: 0, interestedCount: 0 },
			viewerRsvpStatus: null,
			viewerRsvpRkey: null,
			loggedIn: user.isLoggedIn
		}}
		{adapter}
		{viewer}
		pageUrl={new URL(
			privateEventPath(view.hostProfile.handle ?? view.actorDid, view.rkey),
			page.url.origin
		)}
		share={false}
		mediaUrl={invitePictureUrl(id)}
	>
		{#snippet extraActions()}
			{#if view.state === 'event'}<MeetLink mode={view.eventData.mode} />{/if}
			{#if granted === false && user.did}
				<PrivateEventAccessNotice
					{access}
					did={user.did}
					scopes={GUEST_SCOPES}
					purpose="Private events are kept on the host’s server. atmo needs your permission to open them for you and save your answer in your own account."
					label="Allow atmo to open private events"
					remember="tab"
					{spacesServer}
				/>
			{:else if !choose && !management}
				<p class="text-base-600 dark:text-base-400 text-sm" data-testid="invite-note">
					{offer
						? 'An RSVP with your account adds you to the guest list.'
						: 'Private event. Answering adds you to its guest list.'}
				</p>
			{/if}
			{#if offer && !choose}
				{#key `${id}:${offer.cid}`}<GuestResponse {id} {secret} {offer} {management} />{/key}
			{/if}
		{/snippet}
	</EventView>
{:else if view.state !== 'member'}
	<div class="mx-auto max-w-3xl px-6 py-8 sm:py-12">
		<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Invitation</h1>
		{#if view.state === 'opening'}
			<p class="text-base-600 dark:text-base-400 mt-2" role="status">Opening…</p>
		{:else if view.state === 'not-saved'}
			<p class="text-base-600 dark:text-base-400 mt-2" role="alert" data-invite="not-saved">
				You're on the guest list now, but your answer wasn't saved. Answer on the event's page.
			</p>
			<!-- The address the server made for the event's own page (`privateEventPath`). -->
			<!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
			<Button class="mt-4" href={view.href}>Open the event</Button>
		{:else}
			<p class="text-base-600 dark:text-base-400 mt-2" role="status" data-invite={view.state}>
				{PROBLEMS[view.state]}
			</p>
			{#if RETRY.includes(view.state)}
				<Button class="mt-4" variant="secondary" onclick={open}>Try again</Button>
			{/if}
		{/if}
	</div>
{/if}

{#if prompt && view.state === 'event'}
	<GuestDialog
		{id}
		secret={presentation ? null : secret}
		{presentation}
		title={view.eventData.name}
		initial={offer}
		{possibleReceipt}
		onsubmit={() => (possibleReceipt = true)}
		ondismiss={dismiss}
		onfallback={nativeInvite}
	/>
{/if}
