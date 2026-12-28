<script lang="ts">
	import { resolve } from '$app/paths';
	import { untrack } from 'svelte';
	import { SvelteSet } from 'svelte/reactivity';
	import { loadWeekend } from '#lib/contrail/events.remote.js';
	import { localWeekend } from '#lib/contrail/weekend.js';
	import { Button, Icon } from '@atmo-dev/kit';
	import { MapPin } from '@sketchyicons/svelte';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import HeroGlobe from '#lib/components/HeroGlobe.svelte';
	import DiscoveryRow from '#lib/components/DiscoveryRow.svelte';
	import LocationHelp from '#lib/components/LocationHelp.svelte';
	import EventPoster from '#lib/components/EventPoster.svelte';
	import PersonalEvents from '#lib/components/PersonalEvents.svelte';
	import TopicIcon from '#lib/components/TopicIcon.svelte';
	import { TOPICS } from '#lib/topics.js';
	import { cityContext } from '#lib/cities.js';
	let { data } = $props();
	// Start with the same public page as /events/weekend. Only the browser
	// knows the visitor's exact midnights, including any clock change.
	let weekend = $derived(data.weekendEvents ?? []);
	$effect(() => {
		const local = localWeekend();
		if (local === data.weekend) return;
		let current = true;
		// Kit commands read and write a reactive pending count, not a request dependency.
		void untrack(() => loadWeekend({ weekend: local })).then(
			(page) => {
				if (current) weekend = page.events;
			},
			() => {
				if (current) weekend = [];
			}
		);
		return () => {
			current = false;
		};
	});
	const allHref = `${resolve('/(app)/events')}?filter=all`;
	const topics = $derived(
		TOPICS.filter((t) => data.topicCounts?.[t.slug] !== 0)
			.sort((a, b) => (data.topicCounts?.[b.slug] ?? 0) - (data.topicCounts?.[a.slug] ?? 0))
			.slice(0, 12)
	);
	// Reserve local events before filling the general rows, even for a single result.
	const mineUris = $derived(new SvelteSet(data.myUpcoming.slice(0, 20).map((event) => event.uri)));
	const nearby = $derived(data.nearby?.events.filter((event) => !mineUris.has(event.uri)) ?? []);
	const rows = $derived.by(() => {
		const shown = new SvelteSet([...mineUris, ...nearby.map((event) => event.uri)]);
		const groups = [];
		for (const [title, href, list] of [
			['Popular', resolve('/(app)/events'), data.events],
			['This weekend', resolve('/(app)/events/weekend'), weekend],
			['Upcoming', allHref, data.upcoming ?? []]
		] as const) {
			const events = list.filter((e) => !shown.has(e.uri));
			if (!events.length || (title === 'This weekend' && events.length < 3)) continue;
			if (
				title === 'Popular' &&
				events.length < 3 &&
				events.every((e) => data.upcoming?.some((item) => item.uri === e.uri))
			)
				continue;
			groups.push({ title, href, events });
			for (const event of events) shown.add(event.uri);
		}
		return groups;
	});
</script>

<div class="mx-auto w-full max-w-[108rem] px-5 pt-6 pb-12 sm:px-8 lg:px-12">
	{#if user.isLoggedIn}
		<h1 class="sr-only">Home</h1>
		<PersonalEvents {data}>
			{#snippet children(mine)}
				{#if mine.upcoming.length}
					<DiscoveryRow title="Your events" href={resolve('/(app)/my-events')}>
						{#each mine.upcoming.slice(0, 20) as event (event.uri)}
							<EventPoster
								{event}
								link={mine.privateLinks[event.uri]}
								avatars={data.avatars?.[event.uri]}
							/>
						{/each}
					</DiscoveryRow>
				{/if}
			{/snippet}
		</PersonalEvents>
	{:else}
		<section class="flex items-center justify-between gap-3 sm:gap-8">
			<div>
				<h1 class="max-w-[18ch] text-2xl leading-tight font-bold tracking-tight sm:text-4xl">
					Events for the open social web.
				</h1>
				<div class="mt-4">
					<Button onclick={() => atProtoLoginModalState.show()}>Create event</Button>
				</div>
			</div>
			<div class="w-[38%] max-w-56 shrink-0" aria-hidden="true"><HeroGlobe /></div>
		</section>
	{/if}
	<div class="space-y-10 [p+&]:mt-9 [section+&]:mt-9">
		{#each rows as row (row.title)}
			<DiscoveryRow title={row.title} href={row.href}>
				{#each row.events as event (event.uri)}
					<EventPoster
						{event}
						actor={data.handles[event.did]}
						avatars={data.avatars?.[event.uri]}
					/>
				{/each}
			</DiscoveryRow>
		{/each}
		{#if !rows.some((row) => row.title === 'Upcoming')}
			<a
				href={resolve('/(app)/events?filter=all')}
				class="text-accent-700 dark:text-accent-300 block font-medium hover:underline"
				>Browse all upcoming events →</a
			>
		{/if}
		{#if nearby.length && data.nearby}
			<DiscoveryRow title={`In ${data.nearby.city}`} href={resolve('/(app)/cities')}>
				{#snippet headingHelp()}<LocationHelp />{/snippet}
				{#each nearby as event (event.uri)}
					<EventPoster
						{event}
						actor={data.nearby.handles[event.did]}
						avatars={data.avatars?.[event.uri]}
					/>
				{/each}
			</DiscoveryRow>
		{:else if data.cities?.length}
			<DiscoveryRow title="Cities" href={`${resolve('/(app)/cities')}?choose`} compact>
				{#each data.cities as city (JSON.stringify(city))}
					<a
						class="bg-base-100 hover:bg-base-200 dark:bg-base-900 dark:hover:bg-base-800 rounded-ui flex items-center gap-2 p-4"
						href={resolve(`/(app)/cities?${new URLSearchParams(city)}`)}
					>
						<Icon img={MapPin} class="text-accent-700 dark:text-accent-300 shrink-0" size={20} />
						<div class="min-w-0">
							<div class="truncate font-semibold">{city.city}</div>
							<div class="text-base-600 dark:text-base-400 truncate text-sm">
								{cityContext(city)}
							</div>
						</div>
					</a>
				{/each}
			</DiscoveryRow>
		{/if}
		<a
			href={resolve(`/(app)/cities${nearby.length ? '?choose' : ''}`)}
			class="text-accent-700 dark:text-accent-300 block font-medium hover:underline"
			>{nearby.length ? 'Choose another city' : 'Find events near you'} →</a
		>
		{#if topics.length}
			<DiscoveryRow title="Topics" href={resolve('/(app)/topics')} compact>
				{#each topics as topic (topic.slug)}
					<a
						class="bg-base-100 hover:bg-base-200 dark:bg-base-900 dark:hover:bg-base-800 rounded-ui flex items-center gap-3 p-4 font-medium"
						href={resolve('/(app)/topics/[slug]', { slug: topic.slug })}
					>
						<TopicIcon
							slug={topic.slug}
							class="text-accent-700 dark:text-accent-300 size-5 shrink-0"
						/>{topic.name}
					</a>
				{/each}
			</DiscoveryRow>
		{:else}
			<a href={resolve('/(app)/topics')}>Browse topics →</a>
		{/if}
	</div>
</div>
