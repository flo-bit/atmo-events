<script lang="ts">
	import { Badge, Button, Icon, Label, Modal, Popover, Textarea } from '@atmo-dev/kit';
	import { EventCard } from '@atmo-dev/kit/events';
	import { ChevronDown, LockKeyhole } from '@sketchyicons/svelte';
	import { isHttpError } from '@sveltejs/kit';
	import { untrack } from 'svelte';
	import { goto, invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import HappeningNow from '#lib/components/HappeningNow.svelte';
	import HostEventsSection from '#lib/components/HostEventsSection.svelte';
	import GroupAccessNotice from '#lib/groups/components/GroupAccessNotice.svelte';
	import GroupHeader from '#lib/groups/components/GroupHeader.svelte';
	import { JOIN_MESSAGE_MAX } from '#lib/groups/fields.js';
	import { askGroupAccess } from '#lib/groups/ask-access.js';
	import { dropJoinIntent, keepJoinIntent, readJoinIntent } from '#lib/groups/join-intent.js';
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import {
		roleDropShown,
		turnOnMembersOnlyEvents,
		unlinkGroupSession
	} from '#lib/groups/group.remote.js';
	import { cancelJoin, confirmMember, joinGroup, leave } from '#lib/groups/members.remote.js';

	let { data } = $props();

	let group = $derived(data.group);
	let busy = $state(false);
	let failure: string | null = $state(null);
	/** What became of their last press: a join that let them in, a leave, or a request that was no
	 *  longer waiting when they cancelled it. */
	let note: string | null = $state(null);
	/** A request sent from this page, until the page is loaded again, which then shows it from this
	 *  site's note of it, read back from the host where their sign-in may: asking again is answered
	 *  with the same request. Kept for the group it was sent to, since moving to another group's page
	 *  keeps this component. */
	let requestedOf: string | null = $state(null);
	let requested = $derived(requestedOf === group.did || group.requested);
	let message = $state('');
	// A message typed for one group, or what became of a press there, is not carried to another's
	// page.
	let messageOf: string | null = null;
	$effect.pre(() => {
		if (group.did !== messageOf) {
			messageOf = group.did;
			message = '';
			note = null;
		}
	});
	/** How the group takes members, as atmo read it just now for the person; null when it could not
	 *  read it for them. Never kept from one person's read for another. */
	let joinPolicy = $derived(group.personal?.joinPolicy ?? null);
	/** One join button, whatever the group takes, for one who must first sign in, or allow atmo to
	 *  act for them in groups: pressing it takes them there, and the page goes on when they are back,
	 *  having read how the group takes members. Not to someone with a link, who holds a role in the
	 *  group, nor to one whose server just said no, who is told why instead. */
	let joinFirst = $derived(
		!group.personal &&
			group.canAct &&
			!group.hasLink &&
			(!data.signedIn || (group.askAccess && data.access !== 'refused'))
	);
	/** Members-only events are on, and this link may post them. */
	let postsMembersOnly = $derived(
		data.calendar === 'ready' && Boolean(group.linked?.can.membersOnly)
	);
	/** Private as the person or their link reads it; a visitor sees no private group at all. */
	let isPrivate = $derived(
		group.linked ? !group.linked.meta.public : group.personal ? !group.personal.public : false
	);
	/** Posting for the group, for someone who linked it, is in one pop-up: their own membership is
	 *  not, so each action is in one place. */
	let manageOpen = $state(false);
	/** Posting for the group, offered at the foot of the page: to a member atmo knows of, and to
	 *  someone just told their role doesn't include posting events, who may try again once an admin
	 *  changes that. */
	let offersPosting = $derived(group.member === true || data.noPosting);
	let membersOnlyEvents = $derived(data.membersOnly?.events ?? []);
	/** Members-only events are marked so only while their calendar is still for members alone. */
	let membersAlone = $derived(data.membersOnly?.privacy === 'private');
	/** One list of upcoming events, public and members-only together, by date. */
	let upcoming = $derived(
		[
			...data.upcomingEvents.map((event) => ({ event, membersOnly: false })),
			...membersOnlyEvents.map((event) => ({ event, membersOnly: true }))
		].sort((a, b) => String(a.event.startsAt).localeCompare(String(b.event.startsAt)))
	);
	/** Members-only events are there to turn on, or to finish turning on, at the group host. */
	let membersOnlyToDo = $derived(
		Boolean(
			group.linked &&
			((data.calendar === 'missing' && group.linked.can.turnOnMembersOnly) ||
				(data.calendar === 'ready' && !postsMembersOnly))
		)
	);
	let hasEvents = $derived(
		data.ongoingEvents.length > 0 ||
			data.upcomingEvents.length > 0 ||
			data.pastEvents.length > 0 ||
			membersOnlyEvents.length > 0
	);

	/** The person's own membership: the host's refusals come back in words to show. */
	async function asMember(run: () => Promise<unknown>) {
		busy = true;
		failure = null;
		note = null;
		try {
			await run();
		} catch (e) {
			failure = isHttpError(e) ? e.body.message : 'That did not work. Try again.';
		} finally {
			busy = false;
		}
	}

	const join = () =>
		asMember(async () => {
			const { outcome } = await joinGroup({ groupDid: group.did, message: message || undefined });
			if (outcome === 'pending') requestedOf = group.did;
			else {
				note = "You're a member of this group now.";
				await invalidateAll();
			}
		});

	/** Join or Ask to join, at once when their sign-in holds all that joining asks for; otherwise
	 *  their press is kept for the trip to sign in, which asks for the group permissions too, or
	 *  straight to their server for them, and the page goes on with it when they are back. */
	function pressJoin() {
		if (data.signedIn && !group.askAccess && !data.joinAsks) return join();
		keepJoinIntent({ group: group.did, did: data.you, policy: joinPolicy, message });
		if (!data.signedIn || !data.you) return atProtoLoginModalState.show({ groups: true });
		const did = data.you;
		return asMember(() => askGroupAccess(did));
	}

	// Back from signing in, or from their server, with the group permissions: what they pressed, only
	// for the account that pressed it, and only if the group still takes members as it did when they
	// pressed. The join pressed before the group could be read for them joins a group open to all;
	// for any other they now see what it takes, Ask to join or invitation only, and nothing is sent.
	$effect(() => {
		if (!data.signedIn) return;
		const intent = readJoinIntent(group.did);
		if (!intent) return;
		if (intent.did && intent.did !== data.you) {
			dropJoinIntent();
			return;
		}
		// Without them still, the press is kept for the next try. With them it goes on, even when
		// their server granted none of the rest joining asks for: the next join asks for that again.
		if (group.askAccess) return;
		dropJoinIntent();
		if (!group.personal || group.member !== false || requested) return;
		if (joinPolicy === 'approval') message = intent.message;
		if ((intent.policy ?? 'open') === joinPolicy) untrack(join);
	});

	const cancel = () =>
		asMember(async () => {
			const { outcome } = await cancelJoin({ groupDid: group.did });
			requestedOf = null;
			note = CANCEL_NOTES[outcome];
			// Admitted meanwhile, perhaps.
			await invalidateAll();
		});

	const CANCEL_NOTES = {
		cancelled: null,
		admitted:
			"The group's admins had already let you in, so you're a member now. You can leave the group if you'd rather not be.",
		'not-waiting':
			"Your request was no longer waiting: the group's admins turned it down, or it was withdrawn elsewhere.",
		unknown:
			"Your request was no longer waiting, and whether you were let in couldn't be checked just now. Reload the page shortly."
	} as const;

	const confirm = () =>
		asMember(async () => {
			await confirmMember({ groupDid: group.did });
			await invalidateAll();
		});

	// Leaving asks first, as Unlink does; keeping the membership goes back to Your membership.
	let membershipOpen = $state(false);
	let leaveOpen = $state(false);
	function askLeave() {
		membershipOpen = false;
		leaveOpen = true;
	}
	function keepMembership() {
		leaveOpen = false;
		membershipOpen = true;
	}
	/** Someone who leaves a private group no longer sees it, so they go to the Groups list, which
	 *  says they left; a link of their own still shows it to them. */
	function leaveIt() {
		leaveOpen = false;
		const gone = isPrivate && !group.linked;
		return asMember(async () => {
			await leave({ groupDid: group.did });
			// resolve() covers the base path; the rule can't see it through the query string.
			// eslint-disable-next-line svelte/no-navigation-without-resolve
			if (gone) return goto(`${resolve('/(app)/groups')}?left`, { invalidateAll: true });
			note = 'You left the group.';
			await invalidateAll();
		});
	}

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

	/** Makes the calendar, then sends the form on to the group host's approval; nothing is sent when
	 *  the calendar could not be made, and the page says why. */
	function turnOnThenApprove(event: SubmitEvent) {
		event.preventDefault();
		const form = event.currentTarget as HTMLFormElement;
		void act(
			() => turnOnMembersOnlyEvents({ groupDid: group.did }),
			async () => form.submit()
		);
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
			avatar={group.avatar}
			home={group.linked ? null : group.home}
			{isPrivate}
			eventsCreated={data.eventsCreated}
		>
			{#snippet actions()}
				{#if group.personal && group.member}
					<!-- Leaving their own membership, the same for everyone, in a small menu. -->
					<Popover
						bind:open={membershipOpen}
						aria-label="Your membership"
						side="bottom"
						align="end"
						class="w-56"
					>
						{#snippet trigger({ props })}
							<Button {...props} size="sm" variant="ghost"
								>Your membership <Icon img={ChevronDown} size={14} /></Button
							>
						{/snippet}
						<div class="flex flex-col items-start gap-1">
							<Button size="sm" variant="ghost" disabled={busy} onclick={askLeave}
								>Leave group</Button
							>
						</div>
					</Popover>
				{:else if group.personal && group.member === false && !requested && joinPolicy === 'open'}
					<Button size="sm" variant="primary" disabled={busy} onclick={pressJoin}>Join</Button>
				{:else if joinFirst}
					<Button size="sm" variant="primary" disabled={busy} onclick={pressJoin}
						>{data.signedIn ? 'Join this group' : 'Sign in to join'}</Button
					>
				{/if}
				{#if group.linked}
					{#if group.linked.can.post || postsMembersOnly}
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
			<!-- The person's own place in the group, as far as the host lets them read it. -->
			{#if joinFirst && data.signedIn}
				<p class="text-base-600 dark:text-base-400 mt-4 text-sm">
					You'll go to your server to let atmo act for you in groups, then come back here.
				</p>
			{:else if group.personal || group.unchecked}
				<!-- Unchecked: the group itself could not be read for them, so it says only that. -->
				<section class="mt-4" aria-label="Membership">
					{#if group.requestGone && group.member === false && !requested}
						<p class="text-base-700 dark:text-base-300 mb-3 text-sm" role="status">
							Your request to join is no longer waiting: the group's admins turned it down, or it
							was withdrawn elsewhere.
						</p>
					{/if}
					{#if group.personal && group.member === null && group.askAccess}
						<p class="text-base-600 dark:text-base-400 text-sm" role="status">
							Your server did not let atmo check whether you're a member of this group. Allow atmo
							to act for you in groups to see it.
						</p>
					{:else if group.member === null}
						<p class="text-base-600 dark:text-base-400 text-sm" role="status">
							Whether you're a member of this group couldn't be checked just now. Try again shortly.
						</p>
					{:else if group.member}
						<!-- Said once: a line below already says so after a join, or a cancel that found
						     them let in. -->
						{#if group.admitted}
							<p class="text-base-700 dark:text-base-300 text-sm" role="status">
								The group's admins let you in, so you're a member now.
							</p>
						{:else if !note}
							<p class="text-base-700 dark:text-base-300 text-sm" role="status">You're a member.</p>
						{/if}
						<!-- The membership note in their own account, which atmo could not save for them. -->
						{#if group.confirmed === false}
							<div class="mt-2 flex flex-wrap items-center gap-3">
								<p class="text-base-600 dark:text-base-400 text-sm">
									Your account doesn't show your membership yet:
								</p>
								<Button size="sm" variant="secondary" disabled={busy} onclick={confirm}
									>Save to my account</Button
								>
							</div>
						{/if}
					{:else if requested}
						<div class="flex flex-wrap items-center gap-3">
							<p class="text-base-700 dark:text-base-300 text-sm" role="status">
								Request sent. The group's admins will decide.
							</p>
							<Button size="sm" variant="ghost" disabled={busy} onclick={cancel}
								>Cancel request</Button
							>
						</div>
					{:else if joinPolicy === 'approval'}
						<div class="space-y-2">
							<Label for="join-message">A message for the group's admins (optional)</Label>
							<Textarea
								id="join-message"
								bind:value={message}
								rows={3}
								maxlength={JOIN_MESSAGE_MAX}
							/>
							<div class="flex flex-wrap items-center gap-3">
								<Button variant="secondary" disabled={busy} onclick={pressJoin}>Ask to join</Button>
								<span class="text-base-600 dark:text-base-400 text-sm">
									The group's admins decide who joins.
								</span>
							</div>
						</div>
					{:else if joinPolicy !== 'open'}
						<!-- A live invite admits them, so a plain join is the way in; the host says so when
						     they have none. -->
						<div class="flex flex-wrap items-center gap-3">
							<p class="text-base-600 dark:text-base-400 text-sm" role="status">
								This group takes members by invitation only.
							</p>
							<Button variant="secondary" disabled={busy} onclick={pressJoin}
								>Join if you've been invited</Button
							>
						</div>
					{/if}
				</section>
			{/if}
		</GroupHeader>

		{#if data.notice && data.noticeDone}
			<!-- Something just finished: boxed as the page's other notices are, so it reads as done. -->
			<p
				role="status"
				class="rounded-ui border-base-200 dark:border-base-800 text-base-900 dark:text-base-50 mb-6 border p-4 text-sm font-medium"
			>
				{data.notice}
			</p>
		{:else if data.notice}<p role="status" class="text-base-600 dark:text-base-400 mb-6 text-sm">
				{data.notice}
			</p>{/if}
		{#if group.unreachable}<p role="status" class="text-base-600 dark:text-base-400 mb-6 text-sm">
				The group host couldn't be reached just now, so this page shows the group as anyone sees it.
				Try again shortly.
			</p>{/if}
		{#if note}<p role="status" class="text-base-700 dark:text-base-300 mb-6 text-sm">
				{note}
			</p>{/if}
		{#if failure && !manageOpen}<p
				role="alert"
				class="text-base-950 dark:text-base-50 mb-6 text-sm"
			>
				{failure}
			</p>{/if}

		<!-- Where the join button is offered, pressing it is the ask. Their own sign-in, not a link,
		     shows their own membership, so someone who linked the group is asked here too. -->
		{#if data.access && data.you && (data.accessForMembersOnly || !joinFirst)}
			<div class="mb-6">
				<GroupAccessNotice
					access={data.access}
					did={data.you}
					purpose={group.linked
						? data.accessForMembersOnly
							? "To RSVP to this group's members-only events as yourself, atmo asks your server to act for you in groups."
							: 'To show your own membership here, and save or leave it, atmo asks your server to act for you in groups.'
						: data.accessForMembersOnly
							? "To see this group's members-only events and RSVP to them, atmo asks your server to act for you in groups."
							: 'To join this group, or see it as one of its members, atmo asks your server to act for you in groups.'}
					spacesServer={data.spacesServer}
				/>
			</div>
		{/if}

		<!-- One line, only while there is something to do. -->
		{#if membersOnlyToDo}
			<p class="text-base-600 dark:text-base-400 mb-6 text-sm" role="status">
				{data.calendar === 'missing'
					? 'Members-only events are off. Turn them on in Posting tools.'
					: 'Members-only events need one more approval at the group host. Finish it in Posting tools.'}
			</p>
		{/if}

		<HappeningNow
			events={data.ongoingEvents}
			total={data.ongoingTotal}
			totalIsFloor={data.ongoingTotalIsFloor}
			actor={group.did}
			seeAllHref={resolve('/(app)/p/[actor]/hosting', { actor: group.did })}
			sectionClass="mb-10"
			gridClass="space-y-5"
		/>

		<!-- One list: the group's public events and, for those who may see them, its members-only
		     events, by date. Members-only events live in the group's calendar space, not the public
		     index, so each leads to its own page, and is marked members-only only while its calendar
		     is still for members alone, as read with them. -->
		{#if upcoming.length > 0 || data.membersOnly}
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
				{#if data.membersOnly}
					{#if !data.membersOnly.unread && data.membersOnly.privacy === 'public'}
						<p class="text-base-600 dark:text-base-400 mb-4 text-sm" role="status">
							This group's calendar can now be read by more than its members, so these events are no
							longer members-only.
						</p>
					{:else if !data.membersOnly.unread && data.membersOnly.privacy === 'unknown'}
						<p class="text-base-600 dark:text-base-400 mb-4 text-sm" role="status">
							Whether this group's calendar is still for its members alone couldn't be checked just
							now.
						</p>
					{/if}
					{#if data.membersOnly.stoppedAt}
						<p class="text-base-600 dark:text-base-400 mb-4 text-sm" role="status">
							atmo stopped reading this group's calendar at {data.membersOnly.stoppedAt} events, so some
							upcoming ones may be missing here.
						</p>
					{/if}
					{#if data.membersOnly.unread}
						<p class="text-base-600 dark:text-base-400 mb-4 text-sm" role="status">
							Members-only events couldn't be loaded right now. Try again shortly.
						</p>
					{/if}
				{/if}
				{#if upcoming.length > 0}
					<ul class="space-y-5">
						{#each upcoming as { event, membersOnly } (event.uri)}
							{@const editable = membersOnly ? postsMembersOnly : Boolean(group.linked?.can.post)}
							<li data-testid={membersOnly ? 'members-only-event' : 'event'}>
								{#if membersOnly}
									<EventCard
										{event}
										href={resolve('/(app)/groups/[actor]/events/[rkey]', {
											actor: group.did,
											rkey: event.rkey
										})}
									/>
								{:else}
									<EventCard {event} actor={group.did} />
								{/if}
								{#if (membersOnly && membersAlone) || editable}
									<p class="mt-1 flex items-center gap-3 text-xs">
										{#if membersOnly && membersAlone}
											<Badge><Icon img={LockKeyhole} size={12} class="mr-1" />Members only</Badge>
										{/if}
										{#if editable}
											<a
												class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 font-medium transition-colors"
												href={resolve('/(app)/groups/[actor]/events/[rkey]/edit', {
													actor: group.did,
													rkey: event.rkey
												})}>Edit</a
											>
										{/if}
									</p>
								{/if}
							</li>
						{/each}
					</ul>
				{:else if !data.membersOnly?.unread}
					<p class="text-base-600 dark:text-base-400 text-sm">No upcoming members-only events.</p>
				{/if}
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

		{#if !hasEvents && !data.membersOnly}
			<div
				class="border-base-200 dark:border-base-800 bg-base-100 dark:bg-base-950/50 mb-10 rounded-2xl border p-8 text-center"
			>
				<p class="text-base-600 dark:text-base-400 py-12 text-center">
					This group hasn't posted any events yet.
				</p>
			</div>
		{/if}

		<!-- Posting as the group, offered only to its members, since only they can hold a role that
		     posts, and again to someone just told their role doesn't: a quiet line at the foot of the
		     page. atmo can't tell which roles post, so pressing it goes to the group host, and on to a
		     new event if what is approved there lets atmo post. Not offered while the link is kept but
		     the host can't be reached or won't show the group to this site: approving again would
		     change nothing. -->
		{#if !group.linked && group.canAct && data.signedIn && !group.unreachable && !group.hidden && (group.relink || offersPosting || group.hasLink)}
			{@const host = group.hostSite?.name ?? 'the group host'}
			<div
				class="border-base-200 dark:border-base-800 text-base-600 dark:text-base-400 mb-10 flex flex-wrap items-center gap-x-2 gap-y-1 border-t pt-4 text-sm"
			>
				{#if group.moved}
					<!-- Approved at the group's old host, which atmo never asks for it again. -->
					<form method="POST" action="/oauth/group/link" class="contents">
						<input type="hidden" name="group" value={group.did} />
						<input type="hidden" name="then" value="post" />
						<span>This group has moved to {host}, so posting for it stopped working.</span>
						<Button type="submit" variant="link" size="sm">Approve again at {host}</Button>
					</form>
				{:else if group.relink}
					<form method="POST" action="/oauth/group/link" class="contents">
						<input type="hidden" name="group" value={group.did} />
						<input type="hidden" name="then" value="post" />
						<span>Posting for this group stopped working at {host}.</span>
						<Button type="submit" variant="link" size="sm">Approve again</Button>
					</form>
				{:else if offersPosting}
					<form method="POST" action="/oauth/group/link" class="contents">
						<input type="hidden" name="group" value={group.did} />
						<input type="hidden" name="then" value="post" />
						<span>Do you post events for this group?</span>
						<Button type="submit" variant="link" size="sm">Approve posting</Button>
					</form>
				{/if}
				{#if group.moved || group.relink || offersPosting}
					{@render approvalHint('w-full')}
				{/if}
				<!-- A link the host refuses, or one that broke, can still come off. -->
				{#if group.hasLink}
					<Button variant="link" size="sm" disabled={busy} onclick={askUnlink}
						>Stop posting for this group</Button
					>
				{/if}
				{#if offersPosting && !group.relink && !group.moved}
					<details class="w-full">
						<summary class="hover:text-base-800 dark:hover:text-base-200 cursor-pointer"
							>Why you approve this at {host}</summary
						>
						<p class="mt-1">
							You approve once at {host}, as the group. After that, atmo posts, edits and deletes
							this group's public events for you, as far as your role in the group allows. Joining,
							seeing the group or going to its events never needs this.
						</p>
					</details>
				{/if}
			</div>
		{:else if !group.linked && group.hasLink}
			<!-- The host can't be reached, won't show the group to this site, or is one this site does
			     not ask, so the link can't be approved again, only unlinked. -->
			<div class="border-base-200 dark:border-base-800 mb-10 border-t pt-4">
				<Button variant="link" size="sm" disabled={busy} onclick={askUnlink}
					>Stop posting for this group</Button
				>
			</div>
		{/if}
	</div>
</div>

{#if group.linked}
	{@const linked = group.linked}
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

			{#if data.calendar}
				<section aria-label="Members-only events" class="space-y-2">
					{@render sectionHeading('Members-only events')}
					{#if postsMembersOnly}
						<p class="text-base-700 dark:text-base-300 text-sm">
							On. Choose "Members only" when you post an event.
						</p>
					{:else if data.calendar !== 'ready' && data.calendar !== 'missing'}
						<p class="text-base-600 dark:text-base-400 text-sm" role="status">
							{data.calendar === 'readable'
								? "This group's calendar can be read by more than its members, so atmo posts no members-only events to it."
								: data.calendar === 'unusable'
									? "This group's calendar wasn't set up for atmo to post members-only events to, so atmo posts none to it, and makes no second one. An admin can let a role post to it at the group host."
									: data.calendar === 'no-role'
										? "Your role in this group doesn't let you post to its calendar, so atmo can't post members-only events for you, and approving posting again won't change that. An admin can let your role post to it at the group host."
										: "Whether members-only events are on couldn't be checked just now. Reload to try again."}
						</p>
					{:else}
						<!-- One button: it makes the calendar space, then goes straight on to the group host,
						     since the host gives a link no scope for a space that was not there when it was
						     approved. A calendar made but not yet approved is finished from here, never made
						     again. -->
						<div data-testid="members-only-setup">
							<p class="text-base-700 dark:text-base-300 text-sm">
								{data.calendar === 'missing'
									? "Events only this group's members can see. Turning them on takes one approval at the group host."
									: "One step left: approve at the group host so atmo can post to the members' calendar."}
							</p>
							{#if data.calendar === 'ready' || linked.can.turnOnMembersOnly}
								<form
									method="POST"
									action="/oauth/group/link"
									class="mt-3"
									onsubmit={data.calendar === 'missing' ? turnOnThenApprove : undefined}
								>
									<input type="hidden" name="group" value={group.did} />
									<Button type="submit" size="sm" variant="secondary" disabled={busy}>
										{data.calendar === 'missing'
											? 'Turn on members-only events'
											: 'Approve at the group host'}
									</Button>
									{@render approvalHint('text-base-600 dark:text-base-400 mt-2 text-sm')}
								</form>
							{/if}
						</div>
					{/if}
				</section>
			{/if}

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

{#if group.personal && group.member}
	<Modal bind:open={leaveOpen} title="Leave {group.name}?">
		<p class="text-base-600 dark:text-base-400 text-sm leading-relaxed">
			{#if isPrivate || joinPolicy !== 'open'}
				The group's admins may not let you back in.
			{:else}
				You can join again from this page.
			{/if}
		</p>
		<div class="mt-6 flex justify-end gap-2">
			<Button variant="secondary" onclick={keepMembership}>Keep my membership</Button>
			<Button disabled={busy} onclick={leaveIt}>Leave group</Button>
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
