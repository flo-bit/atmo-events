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
<!-- One line under the choice, the same shape in both ways; with nothing to choose, only for a member's own. -->
{#if (data.canPostAs.group && data.canPostAs.member) || data.postingAs === 'me'}
	<p
		class="text-base-600 dark:text-base-400 mx-auto max-w-3xl px-6 pt-3 text-sm"
		data-testid="post-as-note"
	>
		{#if data.postingAs === 'me'}
			Only members see it. Only you can edit it; admins can take it down.
		{:else}
			Admins who can post for the group can edit it.
		{/if}
	</p>
{/if}
{#if data.postingAs === 'me'}
	<NewOwnEvent {data} />
{:else}
	<NewGroupEvent {data} />
{/if}
