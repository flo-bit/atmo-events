<script lang="ts">
	import NewGroupEvent from './NewGroupEvent.svelte';
	import NewOwnEvent from './NewOwnEvent.svelte';
	import PostAs from './PostAs.svelte';

	// A new event for a group, posted as the group by someone who linked it, or as the member
	// themselves, in their own repo in the group's calendar, which any member may do. Someone who
	// may do both chooses.
	let { data } = $props();
</script>

{#if data.canPostAs.group && data.canPostAs.member}
	<PostAs groupDid={data.group.did} groupName={data.group.name} current={data.postingAs} />
{/if}
{#if data.postingAs === 'me'}
	<NewOwnEvent {data} />
{:else}
	<NewGroupEvent {data} />
{/if}
