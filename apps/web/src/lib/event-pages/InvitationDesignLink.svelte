<script lang="ts">
	import { Icon } from '@atmo-dev/kit';
	import { Palette } from '@sketchyicons/svelte';
	let { href }: { href: string } = $props();
</script>

<!-- Host action paths come from the event route, never from a template. -->
<!-- eslint-disable svelte/no-navigation-without-resolve -->
<a
	{href}
	class="border-base-200 hover:bg-base-100 dark:border-base-700 dark:hover:bg-base-800 flex items-center justify-center gap-2 rounded-xl border px-4 py-2 text-sm font-medium"
>
	<Icon img={Palette} size={18} /> Design invitation
</a>
<!-- eslint-enable svelte/no-navigation-without-resolve -->
