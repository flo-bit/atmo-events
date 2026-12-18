<script lang="ts">
	import { onMount } from 'svelte';
	import { now } from '@atcute/tid';
	import { Button } from '@atmo-dev/kit';
	import type { TileAtproto } from '@atmo-dev/kit/tiles';
	import LoginModal from '../components/LoginModal.svelte';
	import { RSVP_COLLECTION } from '../private-events/ids';
	import { notifyContrailOfUpdate } from '../contrail';
	import { bridge, publicHost } from './player';
	import { coverPolicy } from './cover';
	import { presentationText } from './private';
	import { pinned, type PageRef, type AnswerState, type Counts } from './page';

	let {
		did,
		selection,
		event,
		value,
		account,
		profile,
		initial,
		totals,
		onexit,
		onfailure,
		onanswer
	}: {
		did: string;
		selection: PageRef;
		event: PageRef;
		value: Record<string, unknown> & { name: string; startsAt?: string };
		account?: string;
		profile?: { did: string; handle: string } | null;
		initial: AnswerState;
		totals?: Counts;
		onexit: () => void;
		onfailure?: () => void;
		onanswer?: (answer: AnswerState, counts?: Counts) => void;
	} = $props();
	let runtime = $state.raw<Awaited<ReturnType<typeof publicHost>>>(null);
	const pointer = $derived(pinned(selection, did));
	let rsvp = $derived(initial);
	let counts = $derived(totals);
	const newKey = now();
	const rkey = $derived(rsvp?.rkey ?? newKey);
	let busy = false;
	let closed = false;
	type PromptResult = 'declined' | 'deferred';
	// Kit aborts a prompt when its policy changes. Keep this event's snapshot through
	// incidental refreshes; a different event CID or account remounts the keyed player.
	let pending = $state.raw<{
		policy: ReturnType<typeof bridge>;
		settle: (result: PromptResult) => void;
	} | null>(null);
	async function prompt(signal: AbortSignal): Promise<PromptResult> {
		if (closed || signal.aborted || pending || account || !onanswer) return 'deferred';
		return new Promise((resolve) => {
			const abort = () => pending?.settle('deferred');
			pending = {
				policy: atproto,
				settle(result) {
					signal.removeEventListener('abort', abort);
					resolve(result);
					// Let Kit answer before publishing a queued context refresh, which
					// would otherwise abort the request and turn dismissal into deferral.
					if (result === 'declined') setTimeout(() => (pending = null), 0);
					else pending = null;
				}
			};
			signal.addEventListener('abort', abort, { once: true });
		});
	}
	const projected = $derived(presentationText({ ...value, startsAt: value.startsAt ?? '' }));
	const cover = $derived(coverPolicy(did, event, projected, 'public'));
	const atproto = $derived.by(() => {
		const context = {
			event,
			value: projected,
			account,
			profile,
			structuredConfirmation: runtime?.structuredConfirmation,
			rsvp,
			counts,
			rsvpRkey: rkey,
			prompt: onanswer ? prompt : undefined
		};
		const page = selection;
		const policy = bridge(context, async (status, signal) => {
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
				// Hiding the tab disconnects the frame, not an already committed write.
				if (closed) return;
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
		return { ...policy, ...cover };
	});
	// Kit 0.52 types only allow text. publicHost checks support before enabling objects.
	const policy = $derived((pending?.policy ?? atproto) as TileAtproto);
	function finish(callback = onexit) {
		if (closed) return;
		closed = true;
		callback();
	}
	// TilePlayer also fires onstop while being destroyed. Do not send the next
	// keyed event to the native fallback during that teardown.
	function stopped() {
		queueMicrotask(() => finish());
	}
	function failed() {
		finish(onfailure);
	}
	onMount(() => {
		if (
			!pointer ||
			value.visibility === 'private' ||
			!event.uri.startsWith(`at://${did}/community.lexicon.calendar.event/`)
		)
			failed();
		else
			void publicHost(did)
				.catch(() => null)
				.then((result) => {
					if (closed) return;
					if (!result) failed();
					else runtime = result;
				});
		return () => {
			closed = true;
			pending?.settle('deferred');
			void runtime?.host.stopAll();
		};
	});
</script>

{#if pending}
	<LoginModal ondismiss={() => pending?.settle('declined')} />
{/if}
{#if !onanswer}
	<div class="flex justify-end p-2">
		<Button variant="secondary" onclick={onexit}>Close preview</Button>
	</div>
{/if}
{#if runtime && pointer}
	<runtime.Player
		{pointer}
		host={runtime.host}
		pin
		allowFullscreen={false}
		title={String(value.name)}
		onstop={stopped}
		{...{ atproto: policy, viewport: !!onanswer, autoplay: !onanswer, onerror: failed }}
	/>
{/if}
