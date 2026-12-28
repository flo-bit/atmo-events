<script lang="ts">
	import { resolve } from '$app/paths';
	import { Icon } from '@atmo-dev/kit';
	import { QrCode } from '@sketchyicons/svelte';
	let { mode }: { mode?: string } = $props();
	// The calendar lexicon defaults to in-person when the field is absent.
	const attendance = $derived(mode?.split('#').at(-1) ?? 'inperson');
</script>

{#if attendance === 'inperson' || attendance === 'hybrid'}
	<!-- Meet has no event context. Do not send even the referring invite URL. -->
	<a
		href={resolve('/(app)/tools/meet')}
		rel="noreferrer"
		data-sveltekit-reload
		data-sveltekit-preload-data="off"
		class="border-base-200 hover:bg-base-100 dark:border-base-700 dark:hover:bg-base-800 flex items-center justify-center gap-2 rounded-xl border px-4 py-2 text-sm font-medium"
		><Icon img={QrCode} size={18} />Meet</a
	>
{/if}
