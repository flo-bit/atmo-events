<script lang="ts">
	import EventList from '#lib/components/EventList.svelte';
	let { data } = $props();
</script>

<div class="mx-auto max-w-3xl px-6 py-8">
	<h1 class="mb-6 text-2xl font-bold">This weekend</h1>
	<EventList events={data.events} handles={data.handles} cursor={data.cursor} />
	{#if !data.events.length}<p>No upcoming events this weekend.</p>{/if}
</div>
