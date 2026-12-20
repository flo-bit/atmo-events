<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { yourEvents } from '#lib/server/your-events.js';
	import { withPrivateEvents } from '#lib/private-events/your-events.js';
	type Data = Awaited<ReturnType<typeof yourEvents>>;
	type Read = NonNullable<Data['privateEvents']>;
	let {
		data,
		children
	}: { data: Data; children: Snippet<[ReturnType<typeof withPrivateEvents>, boolean]> } = $props();
	// A response for a previous account or navigation never joins the new list.
	let result = $state.raw<{ read: Read; found: Awaited<Read> }>();
	$effect(() => {
		const read = data.privateEvents;
		if (!read) return;
		let current = true;
		const receive = (found: Awaited<Read>) => {
			if (current) result = { read, found };
		};
		read.then(receive, () => receive({ events: [], incomplete: true }));
		return () => {
			current = false;
		};
	});
	const privateData = $derived(result?.read === data.privateEvents ? result?.found : null);
	const mine = $derived(
		withPrivateEvents(
			{ upcoming: data.myUpcoming, past: data.myPast },
			privateData?.events ?? [],
			Date.now(),
			-Infinity
		)
	);
</script>

{@render children(mine, !!data.privateEvents && !privateData)}
{#if privateData?.incomplete}
	<p
		class="text-base-600 dark:text-base-400 mt-4 text-sm"
		role="status"
		data-testid="your-private-events-incomplete"
	>
		Some of your private events couldn't be loaded just now. Try again shortly.
	</p>
{/if}
