<script lang="ts">
	import { resolve } from '$app/paths';
	import { EventCard } from '@atmo-dev/kit/events';
	import { LockKeyhole } from '@sketchyicons/svelte';
	import EventGroupName from '#lib/components/EventGroupName.svelte';
	import HeroGlobe from '#lib/components/HeroGlobe.svelte';
	import AtmosphereFeatures from '#lib/components/AtmosphereFeatures.svelte';
	import { Button, Icon } from '@atmo-dev/kit';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import { describeLinkBy, privateNoteId } from '#lib/private-events/describe-link.js';
	import { pictureUrl } from '#lib/private-events/pictures.js';
	import { withPrivateEvents, type PrivateLink } from '#lib/private-events/your-events.js';

	let { data } = $props();

	const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

	// Their private events arrive after the page has drawn, and join their public ones then.
	let ownPrivate = $state<Awaited<NonNullable<typeof data.privateEvents>> | null>(null);
	$effect(() => {
		const pending = data.privateEvents;
		// Kept while a reload brings a new list, so the section doesn't flicker.
		if (!pending) ownPrivate = null;
		let current = true;
		// A stream that breaks on the way leaves them as unread, which the page says.
		pending?.then(
			(found) => {
				if (current) ownPrivate = found;
			},
			() => {
				if (current) ownPrivate = { events: [], incomplete: true, groupsUnread: false };
			}
		);
		return () => (current = false);
	});

	let mine = $derived.by(() => {
		const publicOnes = { upcoming: data.myUpcoming, past: data.myPast };
		if (!ownPrivate?.events.length)
			return { ...publicOnes, privateLinks: {} as Record<string, PrivateLink> };
		const now = Date.now();
		return withPrivateEvents(publicOnes, ownPrivate.events, now, now - SEVEN_DAYS_MS);
	});
	let privateEventsIncomplete = $derived(ownPrivate?.incomplete ?? false);
	// A group's calendar that could not be read: the page says so, not that it has no events.
	let groupEventsUnread = $derived(ownPrivate?.groupsUnread ?? false);

	let hasMyEvents = $derived(
		user.isLoggedIn &&
			(mine.upcoming.length > 0 ||
				mine.past.length > 0 ||
				privateEventsIncomplete ||
				groupEventsUnread)
	);
</script>

{#snippet yourEvent(event: (typeof data.myUpcoming)[number])}
	{@const link = mine.privateLinks[event.uri]}
	{#if link?.group}
		{@const noteId = privateNoteId(event.uri)}
		{@const label = `Members-only event · ${link.group.name}`}
		<div data-testid="your-members-only-event" {@attach describeLinkBy(noteId)}>
			<EventCard {event} href={link.href}>
				{#snippet belowTitle()}
					<span id={noteId}>
						<Icon img={LockKeyhole} size={12} class="mr-1 inline align-[-2px]" />{label}
					</span>
				{/snippet}
			</EventCard>
		</div>
	{:else if link}
		{@const noteId = privateNoteId(event.uri)}
		<div data-testid="your-private-event" {@attach describeLinkBy(noteId)}>
			<EventCard {event} href={link.href} mediaUrl={pictureUrl(event.rkey)}>
				{#snippet belowTitle()}
					<span id={noteId}>
						<Icon img={LockKeyhole} size={12} class="mr-1 inline align-[-2px]" />Private event
					</span>
				{/snippet}
			</EventCard>
		</div>
	{:else}
		{@render eventCard(event)}
	{/if}
{/snippet}

<!-- An event card, naming its group when the event was written as one. -->
{#snippet eventCard(event: (typeof data.events)[number], actor?: string)}
	{@const group = data.groups[event.did]}
	{#if group}
		<EventCard {event} {actor}>
			{#snippet belowTitle()}
				<EventGroupName name={group} />
			{/snippet}
		</EventCard>
	{:else}
		<EventCard {event} {actor} />
	{/if}
{/snippet}

<div class="py-8 sm:py-12">
	<section class="home-hero mx-auto mb-16 max-w-3xl px-6" aria-labelledby="home-heading">
		<div class="home-hero-copy">
			<h1
				id="home-heading"
				class="text-base-900 dark:text-base-50 text-4xl font-semibold tracking-tight sm:text-5xl"
			>
				Events for the open social web.
			</h1>
			<div class="mt-7 flex flex-wrap items-center gap-x-6 gap-y-3">
				{#if user.isLoggedIn}
					<Button href={resolve('/(app)/create')}>Create Event</Button>
				{:else}
					<Button onclick={() => atProtoLoginModalState.show()}>Create Event</Button>
				{/if}
				<a
					href={resolve('/(app)/events')}
					class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 text-sm font-medium transition-colors"
				>
					Browse Events &rarr;
				</a>
			</div>
		</div>
		<div class="home-hero-art">
			<HeroGlobe />
		</div>
	</section>

	<div class="mx-auto max-w-3xl px-6">
		{#if hasMyEvents}
			<section class="mb-16">
				<div class="mb-8 flex items-baseline justify-between">
					<h2 class="text-base-900 dark:text-base-50 text-xl font-bold">Your events</h2>
					<a
						href={resolve('/(app)/p/[actor]', { actor: user.profile?.handle || user.did || '' })}
						class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 text-sm font-medium transition-colors"
					>
						Your profile &rarr;
					</a>
				</div>

				<div class="space-y-8">
					{#if mine.upcoming.length > 0}
						<div>
							<h3 class="text-base-600 dark:text-base-400 mb-4 text-sm font-medium">
								Upcoming events
							</h3>
							<div class="grid gap-x-6 gap-y-4 sm:grid-cols-2">
								{#each mine.upcoming.slice(0, 6) as event (event.uri)}
									{@render yourEvent(event)}
								{/each}
							</div>
						</div>
					{/if}

					{#if mine.past.length > 0}
						<div>
							<h3 class="text-base-600 dark:text-base-400 mb-4 text-sm font-medium">
								Recent past events
							</h3>
							<div class="grid gap-x-6 gap-y-4 sm:grid-cols-2">
								{#each mine.past.slice(0, 4) as event (event.uri)}
									{@render yourEvent(event)}
								{/each}
							</div>
						</div>
					{/if}
				</div>
				{#if privateEventsIncomplete}
					<p
						class="text-base-600 dark:text-base-400 mt-6 text-sm"
						role="status"
						data-testid="your-private-events-incomplete"
					>
						Some of your private events couldn't be loaded just now. Try again shortly.
					</p>
				{/if}
				{#if groupEventsUnread}
					<p
						class="text-base-600 dark:text-base-400 mt-6 text-sm"
						role="status"
						data-testid="your-group-events-unread"
					>
						Some of your members-only group events couldn't be loaded just now, so they may be
						missing here. Try again shortly.
					</p>
				{/if}
			</section>
		{/if}

		<div class="mb-8 flex items-baseline justify-between">
			<h2 class="text-base-900 dark:text-base-50 text-xl font-bold">Upcoming Popular Events</h2>
			<a
				href={resolve('/(app)/events')}
				class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 shrink-0 text-sm font-medium whitespace-nowrap transition-colors"
			>
				See all &rarr;
			</a>
		</div>

		{#if data.events.length === 0}
			<p class="text-base-500 text-center text-lg">No upcoming events found.</p>
		{:else}
			<div class="grid gap-x-6 gap-y-4 sm:grid-cols-2">
				{#each data.events as event (event.uri)}
					{@render eventCard(event, data.handles[event.did])}
				{/each}
			</div>
		{/if}

		<AtmosphereFeatures />
	</div>
</div>

<style>
	.home-hero {
		display: grid;
	}
	.home-hero-art {
		grid-row: 1;
		width: min(99%, 25.85rem);
		justify-self: end;
		transform: translateY(-1rem);
	}
	.home-hero-copy {
		position: relative;
		margin-top: -0.5rem;
	}
	@media (min-width: 768px) {
		.home-hero {
			grid-template-columns: repeat(2, minmax(0, 1fr));
		}
		.home-hero-art {
			grid-column: 2;
			width: calc(110% + 0.55rem);
		}
		.home-hero-copy {
			grid-area: 1 / 1;
			margin-top: 16.5rem;
		}
	}
</style>
