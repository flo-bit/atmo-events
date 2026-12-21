<script lang="ts">
	import { EventCoverArt, eventCoverDesigns, type EventCoverDesign } from '@atmo-dev/kit/events';
	import { coverDate } from '#lib/components/cover-date.js';

	let { data } = $props();
	const designs: readonly EventCoverDesign[] = eventCoverDesigns;
</script>

<svelte:head><title>Cover lab</title></svelte:head>
<div class="h-dvh overflow-auto px-5">
	{#each data.events as event (event.uri)}
		{@const date = coverDate(event)}
		<section class="mx-auto max-w-[90rem] pb-6">
			<h2 class="bg-base-50 dark:bg-base-925 sticky top-0 z-10 py-4 font-semibold">{event.name}</h2>
			<div class="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
				{#each designs as design (design)}
					<figure>
						<div class="aspect-square overflow-hidden rounded-xl">
							<EventCoverArt seed={event.uri} name={event.name} {date} {design} />
						</div>
						<figcaption class="mt-1 text-sm capitalize">{design}</figcaption>
					</figure>
				{/each}
			</div>
		</section>
	{/each}
</div>
