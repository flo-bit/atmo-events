<script lang="ts">
	import { onMount } from 'svelte';
	import { now } from '@atcute/tid';
	import { Button } from '@atmo-dev/kit';
	import { RSVP_COLLECTION } from '../private-events/ids';
	import { notifyContrailOfUpdate } from '../contrail';
	import { bridge, restrictedHost } from './player';
	import { pinned, type PageRef, type AnswerState, type Counts } from './page';

	let {
		did,
		selection,
		event,
		value,
		account,
		initial,
		totals,
		onexit,
		onfailure,
		onanswer
	}: {
		did: string;
		selection: PageRef;
		event: PageRef;
		value: Record<string, unknown>;
		account?: string;
		initial: AnswerState;
		totals?: Counts;
		onexit: () => void;
		onfailure?: () => void;
		onanswer?: (answer: AnswerState, counts?: Counts) => void;
	} = $props();
	let runtime = $state.raw<Awaited<ReturnType<typeof restrictedHost>>>(null);
	const pointer = $derived(pinned(selection, did));
	let rsvp = $derived(initial);
	let counts = $derived(totals);
	const newKey = now();
	const rkey = $derived(rsvp?.rkey ?? newKey);
	let busy = false;
	const atproto = $derived.by(() => {
		const context = { event, value, account, rsvp, counts, rsvpRkey: rkey };
		const page = selection;
		return bridge(context, async (status, signal) => {
			if (
				busy ||
				!onanswer ||
				!context.account ||
				context.account !== account ||
				context.event.uri !== event.uri ||
				context.event.cid !== event.cid ||
				page.uri !== selection.uri ||
				page.cid !== selection.cid ||
				context.rsvpRkey !== rkey ||
				context.rsvp?.status !== rsvp?.status
			)
				throw new Error('Reload this event.');
			busy = true;
			try {
				const { answerEvent } = await import('./answer.remote');
				signal.throwIfAborted();
				const saved = await answerEvent({
					...context.event,
					page,
					account: context.account,
					status,
					rkey: context.rsvpRkey,
					existing: !!context.rsvp
				});
				void notifyContrailOfUpdate(
					`at://${context.account}/${RSVP_COLLECTION}/${context.rsvpRkey}`
				);
				if (signal.aborted) return;
				if (counts) {
					const next = { ...counts };
					if (rsvp) next[rsvp.status] = Math.max(0, next[rsvp.status] - 1);
					if (status) next[status]++;
					counts = next;
				}
				rsvp = status ? { status, rkey: context.rsvpRkey } : null;
				onanswer(rsvp, counts);
				return saved ?? undefined;
			} finally {
				busy = false;
			}
		});
	});
	function failed() {
		if (onfailure) onfailure();
		else onexit();
	}
	onMount(() => {
		let closed = false;
		if (!pointer || !event.uri.startsWith(`at://${did}/community.lexicon.calendar.event/`))
			failed();
		else
			void restrictedHost(did)
				.catch(() => null)
				.then((result) => {
					if (closed) return;
					if (!result) failed();
					else runtime = result;
				});
		return () => {
			closed = true;
			void runtime?.host.stopAll();
		};
	});
</script>

<div class="flex justify-end p-2">
	<Button variant="secondary" onclick={onexit}
		>{onanswer ? 'Standard view' : 'Close preview'}</Button
	>
</div>
{#if runtime && pointer}
	<runtime.Player
		{pointer}
		host={runtime.host}
		pin
		allowFullscreen={false}
		title={String(value.name)}
		onstop={onexit}
		{...{ atproto, autoplay: true, onerror: failed }}
	/>
{/if}
