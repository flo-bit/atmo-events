<script lang="ts">
	import { Avatar } from '@atmo-dev/kit';
	import { resolve } from '$app/paths';

	let {
		name,
		account,
		compact = false
	}: {
		name: string;
		account?: { did: string; handle?: string | null; avatar?: string };
		compact?: boolean;
	} = $props();
	let initials = $derived(
		name
			.trim()
			.split(/\s+/)
			.slice(0, 2)
			.map((part) => Array.from(part)[0])
			.join('')
			.toUpperCase()
	);
</script>

{#snippet identity()}
	{#if account?.avatar}
		<Avatar src={account.avatar} {name} aria-hidden="true" />
	{:else}
		<span
			aria-hidden="true"
			class="bg-base-100 dark:bg-base-800 inline-grid size-9 shrink-0 place-items-center overflow-hidden rounded-full text-xs font-medium"
			><bdi>{initials}</bdi></span
		>
	{/if}
	{#if !compact}
		<span class="min-w-0 text-sm">
			<bdi class="block truncate font-medium">{name}</bdi>
			{#if !account}
				<span class="text-base-600 dark:text-base-400 block text-xs">Name only · Unverified</span>
			{:else if account.handle && name !== account.handle}
				<span class="text-base-600 dark:text-base-400 block truncate text-xs"
					>@{account.handle}</span
				>
			{:else if !account.handle && name !== account.did}
				<span class="text-base-600 dark:text-base-400 block truncate text-xs">{account.did}</span>
			{/if}
		</span>
	{/if}
{/snippet}

{#if compact}
	<span class="bg-base-50 dark:bg-base-950 block rounded-full" title={name}
		>{@render identity()}</span
	>
{:else if account}
	<a
		href={resolve('/(app)/p/[actor]', { actor: account.handle || account.did })}
		class="flex min-w-0 items-center gap-3 hover:underline">{@render identity()}</a
	>
{:else}
	<span class="flex min-w-0 items-center gap-3">{@render identity()}</span>
{/if}
