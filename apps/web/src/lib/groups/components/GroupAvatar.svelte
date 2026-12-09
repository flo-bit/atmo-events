<script lang="ts">
	import { cn, Icon } from '@atmo-dev/kit';
	import { Users } from '@sketchyicons/svelte';

	// A group's picture: the kit's Avatar shape and size, with the two-people icon the side bar uses
	// for Groups, where the kit's Avatar can only fall back to one person.
	let {
		name,
		src = null,
		size = 36,
		class: className
	}: {
		/** For screen readers, as the kit's Avatar takes it. */
		name: string;
		/** Its picture; without one, or when it does not load, the icon. */
		src?: string | null;
		size?: number;
		class?: string;
	} = $props();
	let failedSrc = $state<string>();
</script>

<span
	class={cn(
		'border-base-100 bg-accent-50 text-accent-700 dark:border-base-800 dark:text-accent-300 inline-grid size-(--ak-avatar-size) shrink-0 place-items-center overflow-hidden rounded-[45%_49%_44%_48%] border dark:bg-[color-mix(in_srgb,var(--accent-950)_65%,var(--base-950))]',
		className
	)}
	style:--ak-avatar-size={`${size}px`}
	role="img"
	aria-label={name}
>
	{#if src && src !== failedSrc}
		<img {src} alt="" class="block size-full object-cover" onerror={() => (failedSrc = src)} />
	{:else}
		<Icon img={Users} class="size-3/5" />
	{/if}
</span>
