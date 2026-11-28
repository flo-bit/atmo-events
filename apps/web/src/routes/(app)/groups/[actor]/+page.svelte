<script lang="ts">
	import { Button, Modal } from '@atmo-dev/kit';
	import { EventCard } from '@atmo-dev/kit/events';
	import { isHttpError } from '@sveltejs/kit';
	import { goto, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import HappeningNow from '#lib/components/HappeningNow.svelte';
	import HostEventsSection from '#lib/components/HostEventsSection.svelte';
	import GroupHeader from '#lib/groups/components/GroupHeader.svelte';
	import { roleDropShown, unlinkGroupSession } from '#lib/groups/group.remote.js';

	let { data } = $props();

	let group = $derived(data.group);
	let busy = $state(false);
	let failure: string | null = $state(null);
	/** Private as their link reads it; a visitor sees no private group at all. */
	let isPrivate = $derived(group.linked ? !group.linked.meta.public : false);
	/** Posting for the group, for someone who linked it, is in one pop-up. */
	let manageOpen = $state(false);
	let hasEvents = $derived(
		data.ongoingEvents.length > 0 || data.upcomingEvents.length > 0 || data.pastEvents.length > 0
	);

	async function act(run: () => Promise<unknown>, after: () => Promise<void> = invalidateAll) {
		busy = true;
		failure = null;
		try {
			await run();
			await after();
		} catch (e) {
			// The server says why where it can, as a 409 or a 403.
			failure =
				isHttpError(e, 409) || isHttpError(e, 403)
					? e.body.message
					: 'That did not work. Try again shortly.';
		} finally {
			busy = false;
		}
	}

	// Unlink asks first, in a pop-up of its own; from Posting tools, keeping the link goes back to it.
	let unlinkOpen = $state(false);
	let backToManage = false;
	function askUnlink() {
		backToManage = manageOpen;
		manageOpen = false;
		unlinkOpen = true;
	}
	function keepLink() {
		unlinkOpen = false;
		manageOpen = backToManage;
	}
	function unlink() {
		unlinkOpen = false;
		return act(
			() => unlinkGroupSession({ groupDid: group.did }),
			() => goto(resolve('/(app)/groups'), { invalidateAll: true })
		);
	}

	// The notice that their link was dropped for their role is on screen: the server keeps saying it
	// until then, since loading this page's data, as hovering a link to it does, shows nothing.
	$effect(() => {
		if (group.roleRefused) roleDropShown({ groupDid: group.did }).catch(() => {});
	});
</script>

<!-- The group's own page at its group host, where its members, roles and settings are managed:
     on the group host's own site, the origin of the group's PDS, named by its host name, never the
     group's own address, which may be any website. The host's home page when the group's handle
     is not known. In a new tab that can't reach back. -->
{#snippet hostButton(site: { url: string; name: string }, handle: string | null)}
	<!-- eslint-disable svelte/no-navigation-without-resolve -->
	<Button
		href={handle ? new URL(`g/${encodeURIComponent(handle)}`, site.url).href : site.url}
		target="_blank"
		rel="noopener noreferrer"
		variant="secondary"
		size="sm">Manage at {site.name} <span aria-hidden="true">&nearr;</span></Button
	><!-- eslint-enable svelte/no-navigation-without-resolve -->
{/snippet}

<!-- Before each trip to the group host's approval page: what it shows. Not the words on its
     buttons, which are each host's own. -->
{#snippet approvalHint(className: string)}
	<p class={className}>
		{group.hostSite?.name ?? 'The group host'} will show what atmo asks to do as {group.name}.
		Approve it there, then you'll come back here.
	</p>
{/snippet}

{#snippet sectionHeading(text: string)}
	<h3 class="text-base-900 dark:text-base-50 text-sm font-semibold">{text}</h3>
{/snippet}

<!-- A group's page shows it as a host of events, laid out as a person's profile is: who it is, the
     one thing this person can do, then its events. Someone who linked the group goes to it through
     the link out to the group host, so its own address, which repeats the handle, is not linked
     for them. -->
<div class="px-6 py-1 sm:py-2">
	<div class="mx-auto max-w-2xl">
		<GroupHeader
			name={group.name}
			handle={group.handle}
			description={group.description}
			website={group.website}
			home={group.linked ? null : group.home}
			{isPrivate}
			eventsCreated={data.eventsCreated}
		>
			{#snippet actions()}
				{#if group.linked}
					{#if group.linked.can.post}
						<Button
							size="sm"
							href={resolve('/(app)/groups/[actor]/events/new', { actor: group.did })}
							variant="primary">Post an event</Button
						>
					{/if}
					<Button size="sm" variant="secondary" onclick={() => (manageOpen = true)}
						>Posting tools</Button
					>
				{/if}
			{/snippet}
		</GroupHeader>

		{#if data.notice}<p role="status" class="text-base-600 dark:text-base-400 mb-6 text-sm">
				{data.notice}
			</p>{/if}
		{#if group.unreachable}<p role="status" class="text-base-600 dark:text-base-400 mb-6 text-sm">
				The group host couldn't be reached just now, so this page shows the group as anyone sees it.
				Try again shortly.
			</p>{/if}
		{#if failure && !manageOpen}<p
				role="alert"
				class="text-base-950 dark:text-base-50 mb-6 text-sm"
			>
				{failure}
			</p>{/if}

		<HappeningNow
			events={data.ongoingEvents}
			total={data.ongoingTotal}
			totalIsFloor={data.ongoingTotalIsFloor}
			actor={group.did}
			seeAllHref={resolve('/(app)/p/[actor]/hosting', { actor: group.did })}
			sectionClass="mb-10"
			gridClass="space-y-5"
		/>

		<!-- Each upcoming event with its own Edit, for a link that may post. -->
		{#if data.upcomingEvents.length > 0}
			<section class="mb-10" aria-labelledby="upcoming-heading">
				<div class="mb-4 flex items-baseline justify-between">
					<h2 id="upcoming-heading" class="text-base-900 dark:text-base-50 text-lg font-semibold">
						Upcoming Events
					</h2>
					{#if data.hasMoreUpcoming}
						<a
							href={resolve('/(app)/p/[actor]/hosting', { actor: group.did })}
							class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 text-sm font-medium transition-colors"
						>
							See all &rarr;
						</a>
					{/if}
				</div>
				<ul class="space-y-5">
					{#each data.upcomingEvents as event (event.uri)}
						<li data-testid="event">
							<EventCard {event} actor={group.did} />
							{#if group.linked?.can.post}
								<p class="mt-1 flex items-center gap-3 text-xs">
									<a
										class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 font-medium transition-colors"
										href={resolve('/(app)/groups/[actor]/events/[rkey]/edit', {
											actor: group.did,
											rkey: event.rkey
										})}>Edit</a
									>
								</p>
							{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/if}

		{#if data.pastEvents.length > 0}
			<HostEventsSection
				heading="Past Events"
				events={data.pastEvents}
				actor={group.did}
				seeAllHref={data.hasMorePast
					? resolve('/(app)/p/[actor]/past-events', { actor: group.did })
					: null}
			/>
		{/if}

		{#if !hasEvents}
			<div
				class="border-base-200 dark:border-base-800 bg-base-100 dark:bg-base-950/50 mb-10 rounded-2xl border p-8 text-center"
			>
				<p class="text-base-600 dark:text-base-400 py-12 text-center">
					This group hasn't posted any events yet.
				</p>
			</div>
		{/if}

		<!-- Posting as the group: a quiet line at the foot of the page, for someone signed in. atmo
		     can't tell which roles post, so pressing it goes to the group host, and on to a new event if
		     what is approved there lets atmo post. Not offered while the link is kept but the host can't
		     be reached or won't show the group to this site: approving again would change nothing. -->
		{#if !group.linked && group.atHost && data.signedIn && !group.unreachable && !group.hidden}
			{@const host = group.hostSite?.name ?? 'the group host'}
			<div
				class="border-base-200 dark:border-base-800 text-base-600 dark:text-base-400 mb-10 flex flex-wrap items-center gap-x-2 gap-y-1 border-t pt-4 text-sm"
			>
				{#if group.relink}
					<form method="POST" action="/oauth/group/link" class="contents">
						<input type="hidden" name="group" value={group.did} />
						<input type="hidden" name="then" value="post" />
						<span>Posting for this group stopped working at {host}.</span>
						<Button type="submit" variant="link" size="sm">Approve again</Button>
					</form>
				{:else}
					<form method="POST" action="/oauth/group/link" class="contents">
						<input type="hidden" name="group" value={group.did} />
						<input type="hidden" name="then" value="post" />
						<span>Do you post events for this group?</span>
						<Button type="submit" variant="link" size="sm">Approve posting</Button>
					</form>
				{/if}
				{@render approvalHint('w-full')}
				<!-- A link the host refuses, or one that broke, can still come off. -->
				{#if group.hasLink}
					<Button variant="link" size="sm" disabled={busy} onclick={askUnlink}
						>Stop posting for this group</Button
					>
				{/if}
				{#if !group.relink}
					<details class="w-full">
						<summary class="hover:text-base-800 dark:hover:text-base-200 cursor-pointer"
							>Why you approve this at {host}</summary
						>
						<p class="mt-1">
							You approve once at {host}, as the group. After that, atmo posts, edits and deletes
							this group's public events for you, as far as your role in the group allows. Seeing
							the group or going to its events never needs this.
						</p>
					</details>
				{/if}
			</div>
		{:else if !group.linked && group.hasLink}
			<!-- The host can't be reached, won't show the group to this site, or is not this site's
			     group host any more, so the link can't be approved again, only unlinked. -->
			<div class="border-base-200 dark:border-base-800 mb-10 border-t pt-4">
				<Button variant="link" size="sm" disabled={busy} onclick={askUnlink}
					>Stop posting for this group</Button
				>
			</div>
		{/if}
	</div>
</div>

{#if group.linked}
	<Modal bind:open={manageOpen} title="Posting tools for {group.name}">
		<div class="space-y-6">
			{#if failure}<p role="alert" class="text-base-950 dark:text-base-50 text-sm">
					{failure}
				</p>{/if}

			<section aria-label="Posting for the group" class="space-y-2">
				{@render sectionHeading('Posting for the group')}
				<p class="text-base-600 dark:text-base-400 text-sm" role="status">
					You approved posting for this group at {group.hostSite?.name ?? 'the group host'}.
				</p>
				<Button size="sm" variant="ghost" disabled={busy} onclick={askUnlink}
					>Stop posting for this group</Button
				>
			</section>

			<section aria-label="At the group host" class="space-y-2">
				{@render sectionHeading('At the group host')}
				<div class="flex flex-wrap items-center gap-3">
					<p class="text-base-600 dark:text-base-400 text-sm">
						Members, requests to join, roles, name and description are changed there.
					</p>
					{#if group.hostSite}{@render hostButton(group.hostSite, group.handle)}{/if}
				</div>
			</section>
		</div>
	</Modal>
{/if}

{#if group.hasLink || group.linked}
	<Modal bind:open={unlinkOpen} title="Stop posting for {group.name}?">
		<p class="text-base-600 dark:text-base-400 text-sm leading-relaxed">
			This ends only your own approval, so atmo stops posting as this group for you. The group, its
			events, its members and other people's approvals stay as they are. You can approve posting
			again from this page.
		</p>
		<div class="mt-6 flex justify-end gap-2">
			<Button variant="secondary" onclick={keepLink}>Keep posting</Button>
			<Button disabled={busy} onclick={unlink}>Stop posting</Button>
		</div>
	</Modal>
{/if}
