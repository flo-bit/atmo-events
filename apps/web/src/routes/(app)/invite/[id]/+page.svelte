<script lang="ts">
	import InvitePage from '#lib/private-events/components/InvitePage.svelte';
	import { page } from '$app/state';

	let { data } = $props();
</script>

<InvitePage id={page.params.id ?? ''} access={data.access} spacesServer={data.spacesServer} />
