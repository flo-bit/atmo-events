<script lang="ts">
	import { untrack } from 'svelte';
	import EventList from '#lib/components/EventList.svelte';
	import { loadWeekend } from '#lib/contrail/events.remote.js';
	import { localWeekend } from '#lib/contrail/weekend.js';
	import type { EventsPage } from '#lib/contrail/queries.js';
	let { data } = $props();
	let results = $state.raw<Promise<EventsPage>>();
	$effect(() => {
		const weekend = localWeekend();
		const cursor = data.resume;
		// Track route data, not the command's own reactive pending count.
		results =
			weekend === data.weekend ? undefined : untrack(() => loadWeekend({ weekend, cursor }));
	});
</script>

<div class="mx-auto max-w-3xl px-6 py-8">
	<h1 class="mb-6 text-2xl font-bold">This weekend</h1>
	{#await results ?? data}
		<p role="status">Loading events…</p>
	{:then list}
		<EventList events={list.events} handles={list.handles} cursor={list.cursor} />
		{#if !list.events.length}<p>No upcoming events this weekend.</p>{/if}
	{:catch}
		<p role="alert">Couldn’t load events. Try again shortly.</p>
	{/await}
</div>
