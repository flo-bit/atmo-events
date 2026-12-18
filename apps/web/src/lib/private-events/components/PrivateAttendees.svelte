<script lang="ts">
	import { Modal } from '@atmo-dev/kit';
	import type { PrivateEventPage } from '../server/events';
	import type { GuestReply } from '../guest-responses';
	import { ANSWER_WORDS, type RsvpStatus } from '../ids';
	import GuestIdentity from './GuestIdentity.svelte';

	type Group = 'going' | 'interested';
	let {
		attendees,
		named,
		viewer,
		answered,
		previous
	}: {
		attendees: PrivateEventPage['attendees'];
		named: GuestReply[];
		viewer: { did: string | null; handle?: string; displayName?: string; avatar?: string };
		answered: RsvpStatus | null;
		previous: RsvpStatus | null;
	} = $props();
	let open = $state(false);
	let selected = $state<Group>('going');
	function list(group: Group) {
		const people: { name: string; account?: { did: string; handle?: string; avatar?: string } }[] =
			attendees[group]
				.filter((a) => answered === previous || a.did !== viewer.did)
				.map((account) => ({ name: account.name, account }));
		if (answered !== previous && answered === group && viewer.did) {
			people.unshift({
				name: viewer.displayName || viewer.handle || viewer.did,
				account: { ...viewer, did: viewer.did }
			});
		}
		for (const reply of named) if (reply.status === group) people.push({ name: reply.name });
		return people;
	}
	let groups = $derived({ going: list('going'), interested: list('interested') });
</script>

{#each ['going', 'interested'] as const as group (group)}
	{@const people = groups[group]}
	{#if people.length}
		<button
			type="button"
			class="block w-full cursor-pointer text-left"
			onclick={() => {
				selected = group;
				open = true;
			}}
		>
			<strong class="text-sm">{people.length}</strong>
			<span class="text-base-600 dark:text-base-400 text-xs font-semibold tracking-wider uppercase"
				>{ANSWER_WORDS[group]}</span
			>
			<span class="mt-2 flex flex-wrap -space-x-2" aria-hidden="true">
				{#each people.slice(0, 12) as person (person)}
					<GuestIdentity {...person} compact />
				{/each}
				{#if people.length > 12}<span
						class="bg-base-200 dark:bg-base-800 grid size-9 place-items-center rounded-full text-xs"
						>+{people.length - 12}</span
					>{/if}
			</span>
		</button>
	{/if}
{/each}
<Modal bind:open title={`${ANSWER_WORDS[selected]} (${groups[selected].length})`}>
	{#if groups[selected].some((person) => !person.account)}
		<p class="text-base-600 dark:text-base-400 px-6 pb-3 text-sm">
			Names without profiles are unverified.
		</p>
	{/if}
	<ul class="max-h-80 space-y-3 overflow-y-auto px-6 pb-6">
		{#each groups[selected] as person (person)}
			<li><GuestIdentity {...person} /></li>
		{/each}
	</ul>
</Modal>
