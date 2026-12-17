<script lang="ts">
	import Event from '../../e/[rkey]/+page.svelte';
	let { data } = $props();
</script>

<!-- The native event is the search result, including when playback falls back. -->
<svelte:head><meta name="robots" content="noindex" /></svelte:head>

<Event {data} />
