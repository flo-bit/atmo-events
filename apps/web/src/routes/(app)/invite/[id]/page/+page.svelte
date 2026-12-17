<script lang="ts">
	import InvitePage from '#lib/private-events/components/InvitePage.svelte';
	import { page } from '$app/state';
	let { data } = $props();
</script>

{#key page.params.id}
	<InvitePage
		id={page.params.id ?? ''}
		spacesServer={data.spacesServer}
		custom={data.eventViewport}
	/>
{/key}
