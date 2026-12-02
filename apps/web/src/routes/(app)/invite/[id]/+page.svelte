<script lang="ts">
	import InvitePage from '#lib/private-events/components/InvitePage.svelte';
	import { page } from '$app/state';

	let { data } = $props();
</script>

<!-- Another link is another page: it reads its own fragment and opens anew. -->
{#key page.params.id}
	<InvitePage id={page.params.id ?? ''} spacesServer={data.spacesServer} />
{/key}
