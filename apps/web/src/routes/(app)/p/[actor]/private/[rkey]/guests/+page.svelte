<script lang="ts">
	import { user } from '#lib/atproto/auth.svelte.js';
	import GuestList from '#lib/private-events/components/GuestList.svelte';
	import { privateEventPath } from '#lib/private-events/ids.js';
	let { data } = $props();
</script>

<svelte:head><meta name="robots" content="noindex" /></svelte:head>

{#if user.did === data.actorDid}
	{#key privateEventPath(data.actorDid, data.rkey)}
		<GuestList {data} />
	{/key}
{/if}
