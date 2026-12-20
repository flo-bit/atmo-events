<script lang="ts">
	import { Icon } from '@atmo-dev/kit';
	import { Users } from '@sketchyicons/svelte';

	/** The group an event card names, below the event's title. */
	let { name }: { name: string } = $props();
</script>

<Icon img={Users} size={12} class="mr-1 inline align-[-2px]" />{name}
