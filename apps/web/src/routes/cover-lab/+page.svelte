<script lang="ts">
	import {
		accentColors,
		EventCoverArt,
		eventCoverDesigns,
		type EventCoverDesign
	} from '@atmo-dev/kit/events';
	import { coverDate } from '#lib/components/cover-date.js';

	let { data } = $props();
	let override = $state('');
	const designs: readonly EventCoverDesign[] = eventCoverDesigns;
</script>

<svelte:head><title>Cover lab</title></svelte:head>
<div class="flex h-dvh flex-col px-5">
	<label class="mx-auto flex w-full max-w-[90rem] items-center gap-2 pt-3 text-sm">
		Accent
		<select
			class="bg-base-100 dark:bg-base-800 rounded-lg px-3 py-1.5 capitalize"
			bind:value={override}
		>
			<option value="">Auto</option>
			{#each accentColors as color (color)}
				<option value={color}>{color}</option>
			{/each}
		</select>
	</label>
	<div class="overflow-auto">
		{#each data.events as event (event.uri)}
			{@const date = coverDate(event)}
			<section class="mx-auto max-w-[90rem] pb-6">
				<h2 class="bg-base-50 dark:bg-base-925 sticky top-0 z-10 py-4 font-semibold">
					{event.name}
				</h2>
				<div class="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-6">
					{#each designs as design (design)}
						<figure>
							<div class="aspect-square overflow-hidden rounded-xl">
								<EventCoverArt
									seed={event.uri}
									name={event.name}
									{date}
									{design}
									accent={override || event.accent}
								/>
							</div>
							<figcaption class="mt-1 text-sm capitalize">{design}</figcaption>
						</figure>
					{/each}
				</div>
			</section>
		{/each}
	</div>
</div>
