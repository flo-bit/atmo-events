<script lang="ts">
	import PrivatePage from '#lib/event-pages/PrivatePage.svelte';
	import PrivateEventPage from '#lib/private-events/components/PrivateEventPage.svelte';
	let { data } = $props();
</script>

<svelte:head>
	<meta name="robots" content="noindex, nofollow" />
	<meta name="referrer" content="no-referrer" />
</svelte:head>

{#if data.view === 'presentation'}
	{@const current = data}
	{#key `${current.presentation.event.uri}/${current.presentation.event.cid}/${current.member.account}`}
		<PrivatePage
			presentation={current.presentation}
			member={current.member}
			onexit={() => location.replace(current.native)}
		/>
	{/key}
{:else}
	<PrivateEventPage {data} />
{/if}
