<script lang="ts">
	import { Button, Checkbox, Input, Modal } from '@atmo-dev/kit';
	import { invalidateAll } from '$app/navigation';
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import { inviteLinkDate, inviteLinkDateInFull } from '../invite-link-date';
	import { copyInviteLink, createInviteLink, revokeInviteLink } from '../invites.remote';
	import type { InviteLinkInfo } from '../server/invite-store';

	let {
		rkey,
		links,
		custom = false
	}: { custom?: boolean; rkey: string; links: InviteLinkInfo[] | null } = $props();
	let busy = $state(false);
	let useCustom = $state(true);
	let copied = $state(false);
	let notice = $state('');
	let signInAgain = $state(false);
	let sharing = $state(false);
	// Never put a secret in load data, storage, a share-service URL or navigation.
	let current = $state<{ id: string; url: string; once: boolean }>();
	let url = $derived(custom && useCustom ? current?.url.replace('#', '/page#') : current?.url);
	let primary = $derived(
		links?.find((link) => link.id === current?.id && link.recovery === 'saved') ??
			links?.find((link) => link.recovery === 'saved')
	);
	let needsNew = $derived(!!links?.length && !primary && !current?.once);
	const NOTICES = {
		'sign-in': 'Sign in again first, so the link is likely to last until the event ends.',
		'too-far':
			'This event is probably too far off for a link to last. Make one closer to the date.',
		'too-many': 'Revoke a link before making another.'
	};

	function refusal(e: unknown) {
		const message = (e as { body?: { message?: unknown } } | null)?.body?.message;
		return typeof message === 'string' ? message : 'That did not work. Try again.';
	}

	async function deliver(action: 'copy' | 'share') {
		if (!url) return;
		if (action === 'share') {
			try {
				if (navigator.share) return await navigator.share({ url });
			} catch (e) {
				if (e instanceof DOMException && e.name === 'AbortError') return;
			}
			sharing = true;
		} else {
			try {
				await navigator.clipboard.writeText(url);
				copied = true;
			} catch {
				notice = 'Select and copy the link below.';
			}
		}
	}

	async function send(action: 'copy' | 'share', link?: InviteLinkInfo, create = false) {
		if (busy || links === null) return;
		busy = true;
		notice = '';
		signInAgain = copied = false;
		let made = false;
		try {
			if (!link && !create && current?.once) return await deliver(action);
			const target = create ? undefined : (link ?? primary);
			current = undefined;
			if (target) {
				const recovered = await copyInviteLink({ rkey, id: target.id }).catch(() => null);
				if (!recovered) {
					notice = action === 'copy' ? 'Couldn’t copy this link.' : 'Couldn’t share this link.';
					return;
				}
				current = { id: target.id, url: recovered.url, once: false };
			} else {
				const answer = await createInviteLink({ rkey });
				if (answer.state !== 'made') {
					notice = NOTICES[answer.state];
					signInAgain = answer.state === 'sign-in';
					return;
				}
				current = { id: answer.link.id, url: answer.url, once: answer.link.recovery !== 'saved' };
				made = true;
			}
			await deliver(action);
			if (made) await invalidateAll();
		} catch (e) {
			notice = refusal(e);
		} finally {
			busy = false;
		}
	}

	async function revoke(id: string) {
		busy = true;
		notice = '';
		try {
			await revokeInviteLink({ rkey, id });
			if (current?.id === id) {
				current = undefined;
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

{#snippet field()}
	<Input
		readonly
		aria-label="Invite link"
		value={url}
		onfocus={(event) => (event.currentTarget as HTMLInputElement).select()}
	/>
{/snippet}

<div data-testid="invite-links" class="space-y-3 text-sm">
	{#if links === null}
		<p role="status">Your invite links couldn't be read just now.</p>
		{#if current?.once && !sharing}{@render field()}{/if}
	{:else}
		<div class="flex flex-wrap gap-2">
			<Button disabled={busy} onclick={() => send('copy')}
				>{copied
					? 'Link copied'
					: needsNew
						? 'Copy new invitation link'
						: 'Copy invitation link'}</Button
			>
			<Button variant="secondary" disabled={busy} onclick={() => send('share')}
				>{needsNew ? 'Share new link' : 'Share'}</Button
			>
		</div>
		<p class="text-base-600 dark:text-base-400">
			Anyone with a link can see this event. Answering with an account adds them to the guest list.
		</p>
		{#if custom}
			<label class="flex items-center gap-2">
				<Checkbox bind:checked={useCustom} disabled={busy} onchange={() => (copied = false)} />Use
				custom invitation
			</label>
		{/if}
		{#if notice}<p role="alert">{notice}</p>{/if}
		{#if signInAgain}<Button size="sm" onclick={() => atProtoLoginModalState.show()}
				>Sign in again</Button
			>{/if}
		{#if current?.once}<p role="status">
				This link is only available to copy now. Keep a copy before leaving.
			</p>{/if}
		{#if url && !sharing}{@render field()}{/if}
		{#if links.length}
			<details>
				<summary class="cursor-pointer font-medium">Manage links ({links.length})</summary>
				<p class="text-base-600 dark:text-base-400 my-2">
					Revoking a link keeps existing guests. Removed guests can rejoin through any active link.
				</p>
				<ul class="space-y-1">
					{#each links as link (link.id)}
						<li
							class="flex flex-wrap items-center justify-between gap-2"
							data-invite-link={link.id}
						>
							<span class="min-w-0 truncate" title={inviteLinkDateInFull(link.createdAt)}>
								<span class="sr-only">Invite link from</span>
								{inviteLinkDate(link.createdAt)}
								{#if link.recovery !== 'saved'}<span
										class="text-base-600 dark:text-base-400 block text-xs"
										>{link.recovery === 'legacy'
											? 'Older link · Revoke only'
											: 'Copy unavailable'}</span
									>{/if}
							</span>
							<div class="flex">
								{#if link.recovery === 'saved'}
									<Button
										size="sm"
										variant="ghost"
										disabled={busy}
										onclick={() => send('copy', link)}
										>{copied && current?.id === link.id ? 'Copied' : 'Copy'}</Button
									>
									<Button
										size="sm"
										variant="ghost"
										disabled={busy}
										onclick={() => send('share', link)}>Share</Button
									>
								{/if}
								<Button size="sm" variant="ghost" disabled={busy} onclick={() => revoke(link.id)}
									>Revoke</Button
								>
							</div>
						</li>
					{/each}
				</ul>
				<Button
					class="mt-2"
					variant="secondary"
					size="sm"
					disabled={busy}
					onclick={() => send('copy', undefined, true)}>Create another link</Button
				>
			</details>
		{/if}
	{/if}
</div>

<Modal bind:open={sharing} title="Share invitation">
	<div class="space-y-3 px-5 pb-5">
		{#if notice}<p role="alert">{notice}</p>{/if}
		{@render field()}
		<Button onclick={() => deliver('copy')}
			>{copied ? 'Link copied' : 'Copy invitation link'}</Button
		>
	</div>
</Modal>
