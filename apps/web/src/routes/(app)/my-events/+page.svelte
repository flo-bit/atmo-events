<script lang="ts">
	import { ToggleGroup, ToggleGroupItem } from '@atmo-dev/kit';
	import { resolve } from '$app/paths';
	import EventPoster from '#lib/components/EventPoster.svelte';
	import PersonalEvents from '#lib/components/PersonalEvents.svelte';
	let { data } = $props();
	let view = $state('Upcoming');
</script>

<div class="mx-auto max-w-[108rem] px-5 py-8 sm:px-8 lg:px-12">
	<h1 class="mb-5 text-3xl font-bold tracking-tight">My events</h1>
	<ToggleGroup
		type="single"
		bind:value={
			() => view,
			(val) => {
				if (val) view = val;
			}
		}
		class="mb-7 w-fit"
		aria-label="My events"
	>
		{#each ['Upcoming', 'Hosting', 'Past'] as tab (tab)}<ToggleGroupItem value={tab}
				>{tab}</ToggleGroupItem
			>{/each}
	</ToggleGroup>
	<PersonalEvents {data}>
		{#snippet children(mine, pending)}
			{@const list =
				view === 'Past'
					? mine.past
					: view === 'Hosting'
						? mine.upcoming.filter((event) => event.did === data.owner)
						: mine.upcoming}
			{#if list.length}
				<div
					class="grid grid-cols-2 gap-x-4 gap-y-8 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"
				>
					{#each list as event (event.uri)}<EventPoster
							{event}
							link={mine.privateLinks[event.uri]}
						/>{/each}
				</div>
			{:else if !pending}
				<p>
					{view === 'Hosting'
						? 'You’re not hosting any upcoming events.'
						: `No ${view.toLowerCase()} events.`}
				</p>
				<a
					class="text-accent-700 dark:text-accent-300 mt-3 inline-block font-medium hover:underline"
					href={resolve('/(app)/events?filter=all')}>Browse upcoming events →</a
				>
			{/if}
			{#if pending}<p role="status" class="text-base-600 dark:text-base-400 mt-4 text-sm">
					Loading private events…
				</p>{/if}
		{/snippet}
	</PersonalEvents>
</div>
