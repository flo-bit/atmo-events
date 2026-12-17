<script lang="ts">
	import { Button, Checkbox, Input } from '@atmo-dev/kit';
	import { invalidateAll } from '$app/navigation';
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import { inviteLinkDate, inviteLinkDateInFull } from '../invite-link-date';
	import { createInviteLink, revokeInviteLink } from '../invites.remote';
	import type { InviteLinkInfo } from '../server/invite-store';

	// The host's invite links to one event: make and copy one, see which exist, revoke one.
	let {
		rkey,
		links,
		custom = false
	}: { custom?: boolean; rkey: string; links: InviteLinkInfo[] | null } = $props();

	let busy = $state(false);
	/** The link just made. Its secret is kept nowhere else, so it can be shown only now. */
	let made: string | null = $state(null);
	let useCustom = $state(true);
	let copied = $state(false);
	let notice: string | null = $state(null);
	let signInAgain = $state(false);

	const NOTICES = {
		// An estimate: how long a sign-in lasts is their server's to decide.
		'sign-in': 'Sign in again first, so the link is likely to last until the event ends.',
		'too-far':
			'This event is probably too far off for a link to last. Make one closer to the date.',
		'too-many': 'Revoke a link before making another.'
	} as const;

	function refusal(e: unknown): string {
		const message = (e as { body?: { message?: unknown } } | null)?.body?.message;
		return typeof message === 'string' ? message : 'That did not work. Try again.';
	}

	function linkUrl(url: string) {
		return custom && useCustom ? url.replace('#', '/page#') : url;
	}

	async function copy() {
		busy = true;
		notice = null;
		signInAgain = false;
		copied = false;
		try {
			const isNew = !made;
			if (!made) {
				const answer = await createInviteLink({ rkey });
				if (answer.state !== 'made') {
					notice = NOTICES[answer.state];
					signInAgain = answer.state === 'sign-in';
					return;
				}
				made = answer.url;
			}
			// Before the page is read again: a browser lets a click copy only for a short while. It
			// may refuse the clipboard anyway; the link is shown either way.
			await navigator.clipboard.writeText(linkUrl(made)).then(
				() => (copied = true),
				() => {}
			);
			if (isNew) await invalidateAll();
		} catch (e) {
			notice = refusal(e);
		} finally {
			busy = false;
		}
	}

	async function revoke(id: string) {
		busy = true;
		notice = null;
		try {
			await revokeInviteLink({ rkey, id });
			if (made?.includes(`/invite/${id}#`)) {
				made = null;
				copied = false;
			}
			await invalidateAll();
		} catch (e) {
			notice = refusal(e);
		} finally {
			busy = false;
		}
	}
</script>

<div data-testid="invite-links">
	{#if custom}
		<label class="mt-3 flex items-center gap-2 text-sm">
			<Checkbox bind:checked={useCustom} disabled={busy} onchange={() => (copied = false)} />
			Use custom invitation
		</label>
	{/if}
	<Button class="mt-2 w-full" size="sm" variant="secondary" disabled={busy} onclick={copy}>
		<!-- A link's secret is kept nowhere, so one made earlier can't be copied again: with links
		     already there and none made on this visit, the button makes another, and says so. -->
		{copied
			? 'Link copied'
			: !made && links && links.length > 0
				? 'New invite link'
				: 'Copy invite link'}
	</Button>
	{#if made}
		<Input
			class="mt-2"
			readonly
			aria-label="Invite link"
			value={linkUrl(made)}
			onfocus={(event) => (event.currentTarget as HTMLInputElement).select()}
		/>
	{/if}
	{#if notice}<p role="alert" class="text-base-950 dark:text-base-50 mt-2 text-sm">{notice}</p>{/if}
	{#if signInAgain}
		<Button class="mt-2" size="sm" onclick={() => atProtoLoginModalState.show()}
			>Sign in again</Button
		>
	{/if}
	{#if links === null}
		<p class="text-base-600 dark:text-base-400 mt-2 text-sm" role="status">
			Your invite links couldn't be read just now.
		</p>
	{:else if links.length > 0}
		<ul class="mt-2 space-y-1">
			{#each links as link (link.id)}
				<li
					class="text-base-600 dark:text-base-400 flex items-center justify-between gap-2 text-sm"
					data-invite-link={link.id}
				>
					<!-- One line whatever the date looks like where the host is: cut short with an ellipsis
					     before it wraps or pushes Revoke out. -->
					<span class="min-w-0 truncate" title={inviteLinkDateInFull(link.createdAt)}>
						<span class="sr-only">Invite link from</span>
						{inviteLinkDate(link.createdAt)}
					</span>
					<Button
						class="shrink-0"
						size="sm"
						variant="ghost"
						disabled={busy}
						onclick={() => revoke(link.id)}>Revoke</Button
					>
				</li>
			{/each}
		</ul>
	{/if}
</div>
