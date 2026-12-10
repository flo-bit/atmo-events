<script lang="ts">
	import MembersOnlyEventPage from '#lib/groups/components/MembersOnlyEventPage.svelte';

	let { data } = $props();
</script>

<MembersOnlyEventPage {data} />
