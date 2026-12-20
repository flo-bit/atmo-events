<script lang="ts">
	import { resolve } from '$app/paths';
	import { Icon } from '@atmo-dev/kit';
	import { EventCard } from '@atmo-dev/kit/events';
	import { Users } from '@sketchyicons/svelte';
	import { user } from '#lib/atproto/auth.svelte.js';
	import type { FlatEventRecord } from '#lib/contrail.js';
	import { allowedPublicEvent } from '#lib/event-pages/creators.js';
	import { eventPage } from '#lib/event-pages/page.js';

	let {
		event,
		actor,
		group
	}: {
		event: FlatEventRecord;
		actor?: string;
		/** The name of the group the event belongs to, when it was written as a group. */
		group?: string;
	} = $props();
	const editable = $derived(
		user.did === event.did && allowedPublicEvent(event) && eventPage(event, event.did)
	);
</script>

{#snippet byGroup()}
	<Icon img={Users} size={12} class="mr-1 inline align-[-2px]" />{group}
{/snippet}

{#if editable}
	<div>
		<EventCard {event} {actor} belowTitle={group ? byGroup : undefined} />
		<a
			href={resolve('/(app)/p/[actor]/e/[rkey]/edit', { actor: event.did, rkey: event.rkey })}
			class="text-accent-700 dark:text-accent-300 mt-1 inline-block py-1 text-sm hover:underline"
			aria-label={`Edit ${event.name}`}>Edit</a
		>
	</div>
{:else}
	<EventCard {event} {actor} belowTitle={group ? byGroup : undefined} />
{/if}
