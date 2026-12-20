<script lang="ts">
	import { resolve } from '$app/paths';

	// Who the event is posted as, for someone who may post it either way. Two links, so a choice is
	// a page to go to and what was typed is not carried over: the form below starts empty each time.
	let {
		groupDid,
		groupName,
		current
	}: { groupDid: string; groupName: string; current: 'group' | 'me' } = $props();

	const asGroup = $derived(resolve('/(app)/groups/[actor]/events/new', { actor: groupDid }));
	const asMe = $derived(`${asGroup}?as=me`);

	const base =
		'block rounded-2xl border p-4 transition-colors focus-visible:outline-2 focus-visible:outline-offset-2';
	const on = 'border-accent-500 bg-accent-50 dark:bg-accent-950/40';
	const off =
		'border-base-200 dark:border-base-800 hover:border-base-400 dark:hover:border-base-600';
</script>

<nav aria-label="Post as" class="mx-auto max-w-3xl px-6 pt-6" data-testid="post-as">
	<p class="text-base-900 dark:text-base-50 mb-2 text-sm font-semibold">Post as</p>
	<div class="grid gap-3 sm:grid-cols-2">
		<!-- eslint-disable svelte/no-navigation-without-resolve -->
		<a
			href={asGroup}
			class="{base} {current === 'group' ? on : off}"
			aria-current={current === 'group' ? 'page' : undefined}
		>
			<span class="text-base-900 dark:text-base-50 block text-sm font-semibold">{groupName}</span>
			<span class="text-base-600 dark:text-base-400 mt-1 block text-sm">
				From the group, public or members-only. Admins who can post for the group can change it.
			</span>
		</a>
		<a
			href={asMe}
			class="{base} {current === 'me' ? on : off}"
			aria-current={current === 'me' ? 'page' : undefined}
		>
			<span class="text-base-900 dark:text-base-50 block text-sm font-semibold"
				>You, in {groupName}</span
			>
			<span class="text-base-600 dark:text-base-400 mt-1 block text-sm">
				Members only, as an event you posted. Only you can change it; admins can take it down.
			</span>
		</a>
		<!-- eslint-enable svelte/no-navigation-without-resolve -->
	</div>
</nav>
