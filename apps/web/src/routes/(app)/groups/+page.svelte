<script lang="ts">
	import { Badge, Button, Input, Label } from '@atmo-dev/kit';
	import GroupAvatar from '#lib/groups/components/GroupAvatar.svelte';
	import { resolve } from '$app/paths';
	import { ATMOSPHERE_GROUPS_URL } from '#lib/groups/ids.js';
	import { tick } from 'svelte';

	let { data } = $props();

	// "Make a group" opens the group host in a new tab. Once this tab is back in front after that,
	// point at where the new group's address goes.
	let madeGroup = false;
	let backFromMaking = $state(false);
	let postFormOpen = $state(false);
	async function cameBack() {
		if (!madeGroup || backFromMaking || document.visibilityState !== 'visible') return;
		backFromMaking = true;
		postFormOpen = true;
		await tick();
		const field = document.getElementById('group-link');
		field?.scrollIntoView({ block: 'center' });
		field?.focus();
	}
</script>

<svelte:window onfocus={cameBack} />
<svelte:document onvisibilitychange={cameBack} />

<div class="mx-auto max-w-3xl px-6 py-8 sm:py-12">
	<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">Groups</h1>
	<p class="text-base-700 dark:text-base-300 mt-2">
		A group is a community with its own page that others can find, where members whose role allows
		it post as the group. Group events are made from the group's page, as the group.
		<!-- eslint-disable svelte/no-navigation-without-resolve -->
		<a
			href={ATMOSPHERE_GROUPS_URL}
			target="_blank"
			rel="noopener noreferrer"
			class="text-accent-600 hover:text-accent-700 dark:text-accent-400 dark:hover:text-accent-300 font-medium whitespace-nowrap transition-colors"
			>What are Atmosphere groups?</a
		><!-- eslint-enable svelte/no-navigation-without-resolve -->
	</p>

	{#if data.notice}
		<p role="status" class="text-base-600 dark:text-base-400 mt-4 text-sm">{data.notice}</p>
	{/if}

	{#if data.linked.length > 0}
		<section class="mt-8" aria-labelledby="linked-groups">
			<h2 id="linked-groups" class="text-base-900 dark:text-base-50 text-lg font-semibold">
				Groups you post for
			</h2>
			<ul class="divide-base-200 dark:divide-base-800 mt-2 divide-y">
				{#each data.linked as group (group.did)}
					<li>
						<a
							href={resolve('/(app)/groups/[actor]', { actor: group.did })}
							class="hover:bg-base-100 dark:hover:bg-base-900/50 -mx-2 flex items-center gap-3 rounded-lg px-2 py-3 transition-colors"
						>
							<GroupAvatar name={group.name} size={32} />
							<span class="min-w-0 flex-1">
								<span class="text-base-900 dark:text-base-50 flex items-center gap-2 font-medium">
									<span class="truncate">{group.name}</span>
									<Badge>You post for it</Badge>
								</span>
								{#if group.handle}
									<span class="text-base-600 dark:text-base-400 block truncate text-sm"
										>@{group.handle}</span
									>
								{/if}
							</span>
						</a>
					</li>
				{/each}
			</ul>
		</section>
	{:else if data.linkedUnavailable}
		<section class="mt-8" aria-labelledby="linked-groups">
			<h2 id="linked-groups" class="text-base-900 dark:text-base-50 text-lg font-semibold">
				Groups you post for
			</h2>
			<p class="text-base-600 dark:text-base-400 mt-2 text-sm">
				This list could not be loaded. Try again shortly.
			</p>
		</section>
	{/if}

	{#if data.canLink}
		{#if data.newGroupUrl}
			<!-- The group host's own page, in a new tab that can't reach back. -->
			<div class="mt-8 flex flex-wrap items-center gap-3">
				<!-- eslint-disable svelte/no-navigation-without-resolve -->
				<Button
					href={data.newGroupUrl}
					target="_blank"
					rel="noopener noreferrer"
					variant="primary"
					onclick={() => (madeGroup = true)}
					>Make a group <span aria-hidden="true">&nearr;</span></Button
				><!-- eslint-enable svelte/no-navigation-without-resolve -->
				<span class="text-base-600 dark:text-base-400 text-sm">
					Make the group at the group host, then post its events from the group's page here.
				</span>
			</div>
		{/if}
	{/if}

	{#if data.canLink}
		<!-- For a group the lists above don't show: mostly someone who hasn't let atmo list their
		     groups. Members post from a group's own page. -->
		<details class="mt-8 text-sm" bind:open={postFormOpen}>
			<summary
				class="text-base-600 hover:text-base-800 dark:text-base-400 dark:hover:text-base-200 cursor-pointer"
				>Post events for a group that isn't listed here?</summary
			>
			{#if backFromMaking}
				<p role="status" class="text-base-900 dark:text-base-50 mt-3 font-medium">
					Made your group? Enter its address here to post its events.
				</p>
			{/if}
			<form method="POST" action="/oauth/group/link" class="mt-3 flex flex-wrap items-end gap-2">
				<div class="min-w-0 flex-1">
					<Label for="group-link">Group address</Label>
					<Input
						id="group-link"
						name="group"
						placeholder="group.example.com"
						aria-describedby="group-link-help"
						required
					/>
				</div>
				<Button type="submit" variant="secondary">Approve posting</Button>
				<div id="group-link-help" class="text-base-600 dark:text-base-400 w-full space-y-1">
					<p>
						Enter the group's address. You'll approve atmo at the group host to post events as the
						group. It only works if your role in the group allows posting.
					</p>
					<p>Seeing a group or going to its events never needs this.</p>
				</div>
			</form>
		</details>
	{/if}
</div>
