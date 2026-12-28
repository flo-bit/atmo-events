<script lang="ts">
	import { Icon, IconButton } from '@atmo-dev/kit';
	import { ChevronLeft, ChevronRight } from '@sketchyicons/svelte';
	import type { Snippet } from 'svelte';
	let {
		title,
		href,
		compact = false,
		headingHelp,
		children
	}: {
		title: string;
		href: string;
		compact?: boolean;
		headingHelp?: Snippet;
		children: Snippet;
	} = $props();
	const id = $props.id();
	let row: HTMLDivElement;
	let left = $state(false);
	let right = $state(false);
	function update() {
		left = row.scrollLeft > 1;
		right = row.scrollWidth - row.clientWidth - row.scrollLeft > 1;
	}
	function observe(node: HTMLDivElement) {
		const resize = new ResizeObserver(update);
		resize.observe(node);
		const content = new MutationObserver(update);
		content.observe(node, { childList: true });
		return () => {
			resize.disconnect();
			content.disconnect();
		};
	}
	function move(direction: number) {
		row.scrollBy({ left: direction * row.clientWidth });
	}
</script>

<section aria-labelledby={id}>
	<div class="mb-3 flex items-center gap-2 sm:mb-4">
		<div class="mr-auto flex min-w-0 items-center gap-1">
			<h2 {id} class="text-xl font-bold tracking-tight wrap-anywhere sm:text-2xl">{title}</h2>
			{@render headingHelp?.()}
		</div>
		<!-- Resolved by the parent route. -->
		<!-- eslint-disable svelte/no-navigation-without-resolve -->
		<a
			{href}
			aria-label={`See all: ${title}`}
			class="text-base-600 hover:text-accent-700 dark:text-base-400 dark:hover:text-accent-300 shrink-0 py-2 text-sm font-medium"
			>See all</a
		>
		<!-- eslint-enable svelte/no-navigation-without-resolve -->
		<!-- Keep the measured controls' footprint from SSR, including when the rail fits. -->
		<div class="ml-2 hidden shrink-0 gap-1 sm:flex" class:invisible={!left && !right}>
			<IconButton label={`Previous: ${title}`} disabled={!left} onclick={() => move(-1)}
				><Icon img={ChevronLeft} size={19} /></IconButton
			>
			<IconButton label={`Next: ${title}`} disabled={!right} onclick={() => move(1)}
				><Icon img={ChevronRight} size={19} /></IconButton
			>
		</div>
	</div>
	<div
		bind:this={row}
		{@attach observe}
		onscroll={update}
		class="rail -m-1.5 grid snap-x snap-mandatory [scrollbar-width:none] grid-flow-col gap-4 overflow-x-auto overflow-y-hidden overscroll-x-contain scroll-smooth p-1.5 [&::-webkit-scrollbar]:hidden [&>*]:snap-start"
		class:compact
		data-sveltekit-preload-data="off"
	>
		{@render children()}
	</div>
</section>

<style>
	.rail {
		--columns: 1.55;
		scroll-padding-inline: 0.375rem;
		grid-auto-columns: calc((100% + 1rem) / var(--columns) - 1rem);
	}
	.compact {
		--columns: 2.4;
	}
	@media (min-width: 32rem) {
		.rail {
			--columns: 2.45;
		}
		.compact {
			--columns: 3.4;
		}
	}
	@media (min-width: 48rem) {
		.rail {
			--columns: 3;
		}
		.compact {
			--columns: 4;
		}
	}
	@media (min-width: 64rem) {
		.rail {
			--columns: 4;
		}
		.compact {
			--columns: 5;
		}
	}
	@media (min-width: 80rem) {
		.rail {
			--columns: 5;
		}
		.compact {
			--columns: 6;
		}
	}
	@media (min-width: 100rem) {
		.rail {
			--columns: 6;
		}
		.compact {
			--columns: 7;
		}
	}
</style>
