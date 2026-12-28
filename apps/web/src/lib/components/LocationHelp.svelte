<script lang="ts">
	import { resolve } from '$app/paths';
	import { Icon, Popover } from '@atmo-dev/kit';
	import { CircleQuestionMark } from '@sketchyicons/svelte';
</script>

<Popover aria-label="About this location" side="top" align="start" class="w-72 text-xs">
	{#snippet trigger({ props })}
		<button
			{...props}
			type="button"
			aria-label="About this location"
			class="text-accent-700 dark:text-accent-300 hover:text-accent-800 dark:hover:text-accent-200 inline-flex shrink-0 cursor-pointer items-center justify-center p-1.5"
		>
			<Icon img={CircleQuestionMark} size={20} />
		</button>
	{/snippet}
	<p>
		Your location is estimated from your internet connection. Learn more in our <a
			class="underline"
			href={resolve('/(app)/privacy')}>privacy policy</a
		>.
	</p>
</Popover>
