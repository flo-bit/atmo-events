<script lang="ts">
	import { Button, Icon, Modal, setLinkEmbeds } from '@atmo-dev/kit';
	import { Link } from '@sketchyicons/svelte';
	import { EventEditor } from '@atmo-dev/kit/events';
	import type { EventVisibility } from '@atmo-dev/kit/events-data';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { createInAppAdapter, withVisibilitySwitch } from '#lib/components/editor/adapter.js';
	import ImportEventModal from '#lib/components/ImportEventModal.svelte';
	import type { ImportTarget } from '#lib/import-event-prefill.js';
	import { page } from '$app/state';
	import SpacesAccessNotice from '#lib/components/SpacesAccessNotice.svelte';
	import { createPrivateEventAdapter } from '#lib/private-events/editor-adapter.js';
	import { PRIVATE_LINK_EMBEDS } from '#lib/private-events/embeds.js';
	import { hostScopes } from '#lib/private-events/scopes.js';

	import PagePicker from '#lib/event-pages/PagePicker.svelte';
	import { creatorAllowed, privateCreatorAllowed } from '#lib/event-pages/creators.js';
	import { withPage, type PageRef } from '#lib/event-pages/page.js';

	let { data } = $props();
	let publicPage = $state<PageRef | null>(null);
	let privatePage = $state<PageRef | null>(null);

	const PRIVATE = 'private';
	// The permission step comes back here with Private asked for.
	const fromLink = page.url.searchParams.get('audience') === PRIVATE;
	// svelte-ignore state_referenced_locally
	let visibility = $state<EventVisibility>(fromLink && !data.hostAccess ? PRIVATE : 'public');
	// The link's ask stands until the host chooses in the switch or the dialog.
	let chose = $state(false);
	// Saved privately whenever Private is picked.
	let isPrivate = $derived(visibility === PRIVATE);
	// A private event's description loads nothing by itself, here as on its page; a public one is as before.
	setLinkEmbeds(() => (isPrivate ? PRIVATE_LINK_EMBEDS : {}));

	let viewer = $derived({
		isLoggedIn: user.isLoggedIn,
		canPostToBluesky: user.canPostToBluesky,
		did: user.did ?? null,
		handle: user.profile?.handle,
		displayName: user.profile?.displayName,
		avatar: user.profile?.avatar
	});
	// The editor stays as it is when the choice changes, so what the host typed stays; only where
	// the event is saved changes. The switch stays too, so a host can go back to Public.
	let adapter = $derived.by(() => {
		if (!isPrivate)
			return withPage(createInAppAdapter({ viewer }), data.actorDid, () => publicPage);
		return withVisibilitySwitch(
			createPrivateEventAdapter({ ...viewer, canPostToBluesky: false }, () =>
				privatePage ? { from: null, to: privatePage } : undefined
			)
		);
	});

	// Choosing Private asks first, in a dialog, and the switch moves only on "Make it private". Back
	// from the permission step without it, the dialog opens again, with the button to grant it.
	// svelte-ignore state_referenced_locally
	let asking = $state(fromLink && !!data.hostAccess);
	let answer: ((ok: boolean) => void) | null = null;
	function confirmVisibility(next: EventVisibility): boolean | Promise<boolean> {
		if (next !== PRIVATE) {
			chose = true;
			return true;
		}
		asking = true;
		return new Promise((done) => (answer = done));
	}
	function decide(ok: boolean) {
		chose = true;
		asking = false;
		answer?.(ok);
		answer = null;
	}
	// Closing the dialog any other way (Escape, its X, a click outside) is a choice too, and keeps the
	// current one.
	let opened = false;
	$effect(() => {
		if (asking) opened = true;
		else if (opened) {
			opened = false;
			if (answer || !chose) decide(false);
		}
	});

	// Local drafts for the signed-in account's own new event. No record key, since
	// the page makes a new one each visit. Unset while signed out, so nothing is kept.
	let draftKey = $derived(user.did ? `${user.did}:new` : undefined);

	let editor: ImportTarget | undefined = $state();
	let importing = $state(false);
</script>

{#snippet customPage()}
	{#if isPrivate}
		<PagePicker did={data.actorDid} privateEvent bind:selection={privatePage} />
	{:else}
		<PagePicker did={data.actorDid} bind:selection={publicPage} />
	{/if}
{/snippet}

{#key draftKey}
	<EventEditor
		bind:this={editor}
		{draftKey}
		{...viewer.did === data.actorDid &&
		(isPrivate ? privateCreatorAllowed(data.actorDid) : creatorAllowed(data.actorDid))
			? { eventPage: customPage }
			: {}}
		eventData={null}
		actorDid={data.actorDid}
		rkey={data.rkey}
		{adapter}
		{viewer}
		visibilityOptions={['public', 'unlisted', PRIVATE]}
		{confirmVisibility}
		bind:visibility
	>
		{#snippet headerAction()}
			<Button
				type="button"
				variant="ghost"
				size="sm"
				class="-mr-3"
				onclick={() => (importing = true)}
			>
				<Icon img={Link} size={16} />
				Import event
			</Button>
		{/snippet}
	</EventEditor>
{/key}

<ImportEventModal bind:open={importing} target={() => editor} account={user.did ?? undefined} />

<Modal bind:open={asking} title="Make this event private?">
	<ul class="text-base-700 dark:text-base-300 mt-2 list-disc space-y-1.5 pl-5 text-sm">
		<li>Private events are in beta. Use them at your own risk.</li>
		<li>A private event can't be made public later.</li>
		<li>Only people you invite, by link or by handle, can see it.</li>
	</ul>
	{#if data.hostAccess}
		<div class="mt-4">
			<SpacesAccessNotice
				access={data.hostAccess}
				did={data.actorDid}
				scopes={hostScopes(data.actorDid)}
				purpose="A private event is kept on your own server. atmo needs your permission to create it there and manage its guest list. Asking leaves this page, and what you've typed isn't kept."
				label="Allow atmo to host private events"
				returnTo="/create?audience={PRIVATE}"
				spacesServer={data.spacesServer}
			/>
		</div>
	{/if}
	<div class="mt-6 flex justify-end gap-2">
		<Button variant="secondary" onclick={() => decide(false)}>Keep it public</Button>
		<Button disabled={!!data.hostAccess} onclick={() => decide(true)}>Make it private</Button>
	</div>
</Modal>
