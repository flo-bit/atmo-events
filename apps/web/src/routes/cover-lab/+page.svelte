<script lang="ts">
	import PosterArt, { styles } from '#lib/components/PosterArt.svelte';
	let { data } = $props();
</script>

<svelte:head><title>Cover lab</title></svelte:head>
<div class="h-dvh overflow-auto px-5 pb-6">
	<div class="mx-auto grid max-w-[84rem] min-w-[52rem] grid-cols-5 gap-4">
		{#each styles as style (style)}
			<h2 class="bg-base-50 dark:bg-base-925 sticky top-0 z-10 py-4 font-semibold">{style}</h2>
		{/each}
		{#each data.events as event (event.uri)}
			{#each styles as variant (variant)}
				<div class="aspect-square overflow-hidden rounded-2xl" title={event.name}>
					<PosterArt {event} {variant} />
				</div>
			{/each}
		{/each}
	</div>
</div>
