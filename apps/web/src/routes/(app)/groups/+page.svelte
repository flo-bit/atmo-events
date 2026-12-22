<script lang="ts">
	import { Badge, Button, Input, Label } from '@atmo-dev/kit';
	import GroupAvatar from '#lib/groups/components/GroupAvatar.svelte';
	import { resolve } from '$app/paths';
	import GroupAccessNotice from '#lib/groups/components/GroupAccessNotice.svelte';
	import { ATMOSPHERE_GROUPS_URL } from '#lib/groups/ids.js';
	import { tick } from 'svelte';

	let { data } = $props();

	// Paths are resolved; the query strings are appended to them.
	const listUrl = (query: Record<string, string>) =>
		`${resolve('/(app)/groups')}?${new URLSearchParams(query)}`;

	let moreUrl = $derived(
		data.cursor
			? listUrl({
					...(data.server ? { server: data.server.origin } : {}),
					...(data.q ? { q: data.q } : {}),
					cursor: data.cursor
				})
			: null
	);

	// As an event card writes it.
	function eventDate(startsAt: string): string {
		return new Date(startsAt).toLocaleDateString('en-US', {
			weekday: 'short',
			month: 'short',
			day: 'numeric',
			hour: 'numeric',
			minute: '2-digit'
		});
	}

	// The day of a past event, with its year.
	function eventDay(startsAt: string): string {
		return new Date(startsAt).toLocaleDateString('en-US', {
			month: 'short',
			day: 'numeric',
			year: 'numeric'
		});
	}

	const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

	const JOIN = { open: 'Open', approval: 'Ask to join', invite: 'Invite only' } as const;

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

	const link =
		'text-accent-700 hover:text-accent-800 dark:text-accent-300 dark:hover:text-accent-200 font-medium transition-colors';
	const card =
		'relative flex min-w-0 gap-3 rounded-panel border border-base-300 p-4 transition-colors hover:bg-[color-mix(in_srgb,var(--base-100)_75%,var(--base-200))] dark:border-[color-mix(in_srgb,var(--base-800)_80%,var(--base-950))] dark:hover:bg-base-950';
	const cardLink =
		'rounded-sm text-[15px] leading-snug font-semibold [overflow-wrap:anywhere] after:absolute after:inset-0 focus-visible:outline-2 focus-visible:outline-offset-3 focus-visible:outline-accent-700 dark:focus-visible:outline-accent-300';
</script>

<svelte:window onfocus={cameBack} />
<svelte:document onvisibilitychange={cameBack} />

<!-- A group as a card: the whole card is the link. -->
{#snippet groupCard(group: {
	did: string;
	name: string;
	description?: string | null;
	avatar?: string | null;
	join?: 'open' | 'approval' | 'invite' | null;
	next?: { title: string; startsAt: string; onNow?: true };
	last?: { startsAt: string };
})}
	<li class={card}>
		<GroupAvatar name={group.name} src={group.avatar} size={48} />
		<div class="min-w-0 flex-1">
			<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
				<a href={resolve('/(app)/groups/[actor]', { actor: group.did })} class={cardLink}>
					{group.name}
				</a>
				{#if group.join}
					<Badge variant={group.join === 'open' ? 'soft' : 'outline'}>{JOIN[group.join]}</Badge>
				{/if}
			</div>
			{#if group.next}
				<p class="text-base-700 dark:text-base-300 mt-1 truncate text-sm">
					{#if group.next.onNow}On now{:else}<time datetime={group.next.startsAt}
							>{eventDate(group.next.startsAt)}</time
						>{/if}
					{#if group.next.title}&middot; {group.next.title}{/if}
				</p>
			{/if}
			{#if group.last}
				<p class="text-base-600 dark:text-base-400 mt-1 truncate text-sm">
					Last event <time datetime={group.last.startsAt}>{eventDay(group.last.startsAt)}</time>
				</p>
			{/if}
			{#if group.description}
				<p
					class="text-base-600 dark:text-base-400 mt-1 line-clamp-3 text-sm [overflow-wrap:anywhere]"
				>
					{group.description}
				</p>
			{/if}
		</div>
	</li>
{/snippet}

<!-- The list addresses are this page's own, with a query string: resolved above, or external. -->
<!-- eslint-disable svelte/no-navigation-without-resolve -->
<div class="mx-auto max-w-3xl px-6 py-8 sm:py-12">
	{#if data.view !== 'directory'}
		<div class="mb-6">
			<a href={resolve('/(app)/groups')} class="{link} text-sm"> &larr; All groups </a>
		</div>
	{/if}
	<h1 class="text-base-900 dark:text-base-50 text-2xl font-bold">
		{data.server
			? `Groups at ${data.server.host}`
			: data.view === 'host'
				? 'Groups by host'
				: 'Groups'}
	</h1>

	{#if data.notice}
		<p role="status" class="text-base-600 dark:text-base-400 mt-4 text-sm">{data.notice}</p>
	{/if}

	{#if data.view !== 'host'}
		<form method="GET" action={resolve('/(app)/groups')} role="search" class="mt-6">
			<Label for="group-search" class="sr-only">
				{data.server ? `Search the groups at ${data.server.host}` : 'Search groups'}
			</Label>
			<div class="flex flex-wrap items-center gap-2">
				{#if data.server}
					<input type="hidden" name="server" value={data.server.origin} />
				{/if}
				<div class="min-w-0 flex-1">
					<Input
						id="group-search"
						name="q"
						type="search"
						value={data.q ?? ''}
						maxlength={64}
						placeholder="Search by name or description"
					/>
				</div>
				<Button type="submit" variant="secondary">Search</Button>
			</div>
		</form>
	{/if}

	{#if data.view === 'directory' && (data.yourGroups || data.yourGroupsUnavailable || (data.access && data.you))}
		<section class="mt-8" aria-labelledby="your-groups">
			<h2 id="your-groups" class="text-base-900 dark:text-base-50 text-lg font-semibold">
				Your groups
			</h2>
			{#if data.yourGroups && data.yourGroups.length > 0}
				<ul class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
					{#each data.yourGroups as group (group.did)}
						{@render groupCard(group)}
					{/each}
				</ul>
			{:else if data.yourGroups}
				<p class="text-base-600 dark:text-base-400 mt-2 text-sm">
					atmo doesn't know of any group you're in yet.
				</p>
			{/if}
			{#if data.yourGroupsUnavailable}
				<p class="text-base-600 dark:text-base-400 mt-2 text-sm">
					Your groups could not be loaded. Try again shortly.
				</p>
			{/if}
			<!-- Without this permission the list above can't be read, so the ask sits where it goes. -->
			{#if data.access && data.you}
				<GroupAccessNotice
					access={data.access}
					did={data.you}
					purpose="To see the groups you are in here, private ones too, and to join groups, atmo asks your server to act for you in groups."
					spacesServer={data.spacesServer}
				/>
			{/if}
		</section>
	{/if}

	{#if data.view === 'directory' && data.linked.length > 0}
		<section class="mt-8" aria-labelledby="linked-groups">
			<h2 id="linked-groups" class="text-base-900 dark:text-base-50 text-lg font-semibold">
				Groups you post for
			</h2>
			<ul class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
				{#each data.linked as group (group.did)}
					{@render groupCard(group)}
				{/each}
			</ul>
		</section>
	{:else if data.view === 'directory' && data.linkedUnavailable}
		<section class="mt-8" aria-labelledby="linked-groups">
			<h2 id="linked-groups" class="text-base-900 dark:text-base-50 text-lg font-semibold">
				Groups you post for
			</h2>
			<p class="text-base-600 dark:text-base-400 mt-2 text-sm">
				This list could not be loaded. Try again shortly.
			</p>
		</section>
	{/if}

	{#if data.view === 'directory'}
		<section class="mt-8" aria-labelledby="all-groups">
			{#if data.q}
				<h2 id="all-groups" class="text-base-900 dark:text-base-50 text-lg font-semibold">
					Groups matching “{data.q}”
				</h2>
			{:else if data.yourGroups || data.linked.length > 0}
				<h2 id="all-groups" class="text-base-900 dark:text-base-50 text-lg font-semibold">
					All groups
				</h2>
			{/if}
			{#if data.directory.length > 0}
				<ul class="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
					{#each data.directory as group (group.did)}
						{@render groupCard(group)}
					{/each}
				</ul>
			{:else if data.directoryUnavailable}
				<p class="text-base-600 dark:text-base-400 mt-3 text-sm">
					The groups list could not be loaded. Try again shortly.
				</p>
			{:else if moreUrl}
				<p class="text-base-600 dark:text-base-400 mt-3 text-sm">No groups to show on this page.</p>
			{:else}
				<p class="text-base-600 dark:text-base-400 py-12 text-center">
					{data.q ? `No group matches “${data.q}”.` : 'No groups are listed yet.'}
					{#if data.q}
						<a href={resolve('/(app)/groups')} class="{link} ml-1 whitespace-nowrap"
							>See all groups</a
						>
					{/if}
				</p>
			{/if}
			{#if moreUrl}
				<a href={moreUrl} class="{link} mt-6 inline-block text-sm">More groups &rarr;</a>
			{/if}
		</section>
	{:else if data.view === 'server'}
		<!-- One server's groups: the same list and search, of that server alone. -->
		{#if data.q}
			<h2 class="text-base-900 dark:text-base-50 mt-8 text-lg font-semibold">
				Groups matching “{data.q}”
			</h2>
		{/if}
		{#if data.groups.length > 0}
			<ul class="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
				{#each data.groups as group (group.did)}
					{@render groupCard(group)}
				{/each}
			</ul>
		{:else if moreUrl && !data.unavailable}
			<p class="text-base-600 dark:text-base-400 mt-3 text-sm">No groups to show on this page.</p>
		{:else if !data.unavailable}
			<p class="text-base-600 dark:text-base-400 py-12 text-center">
				{data.q ? 'No group matches that.' : 'No groups at this server yet.'}
			</p>
		{:else}
			<p class="text-base-600 dark:text-base-400 mt-6 text-sm">
				The groups list could not be loaded. Try again shortly.
			</p>
		{/if}
		{#if moreUrl}
			<a href={moreUrl} class="{link} mt-6 inline-block text-sm">More groups &rarr;</a>
		{/if}
	{:else}
		<!-- The servers, each leading to its own list. -->
		{#if data.servers.length > 0}
			<ul class="divide-base-200 dark:divide-base-800 mt-6 divide-y text-sm">
				{#each data.servers as entry (entry.server)}
					<li class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-3">
						<span class="min-w-0">
							<span class="text-base-900 dark:text-base-50 font-medium">{entry.host}</span>
							<span class="text-base-600 dark:text-base-400">
								{count(entry.groups, 'group', 'groups')}
							</span>
						</span>
						<a
							href={listUrl({ server: entry.server })}
							aria-label={`See all groups at ${entry.host}`}
							class={link}>See all &rarr;</a
						>
					</li>
				{/each}
			</ul>
		{:else}
			<p class="text-base-600 dark:text-base-400 mt-6 text-sm">
				{data.serversUnavailable
					? 'This list could not be loaded. Try again shortly.'
					: 'No group hosts are listed yet.'}
			</p>
		{/if}
	{/if}

	<!-- The fine print and the rarer asks, last and small. -->
	<footer class="border-base-200 dark:border-base-800 mt-12 space-y-4 border-t pt-4 text-sm">
		<p class="text-base-600 dark:text-base-400 flex flex-wrap gap-x-4 gap-y-1">
			{#if data.view !== 'host'}
				<a href={listUrl({ by: 'host' })} class={link}>Browse by group host</a>
			{/if}

			<a
				href={ATMOSPHERE_GROUPS_URL}
				target="_blank"
				rel="noopener noreferrer"
				class="{link} whitespace-nowrap">What are Atmosphere groups?</a
			>
		</p>

		{#if data.canLink && data.newGroupUrl}
			<!-- The group host's own page, in a new tab that can't reach back. -->
			<div class="flex flex-wrap items-center gap-3">
				<Button
					href={data.newGroupUrl}
					target="_blank"
					rel="noopener noreferrer"
					variant="secondary"
					onclick={() => (madeGroup = true)}
					>Make a group <span aria-hidden="true">&nearr;</span></Button
				>
				<span class="text-base-600 dark:text-base-400">
					Make it at the group host, then post its events from the group's page here.
				</span>
			</div>
		{/if}

		{#if data.canLink}
			<!-- For a group the lists above don't show: mostly someone who hasn't let atmo list their
			     groups. Members post from a group's own page. -->
			<details bind:open={postFormOpen}>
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
						<p>Members don't need this to join a group or to go to its events.</p>
					</div>
				</form>
			</details>
		{/if}
	</footer>
</div>
<!-- eslint-enable svelte/no-navigation-without-resolve -->
