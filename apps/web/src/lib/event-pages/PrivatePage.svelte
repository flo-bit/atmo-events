<script lang="ts">
	import { onMount } from 'svelte';
	import type { TileAtproto } from '@atmo-dev/kit/tiles';
	import { user } from '#lib/atproto/auth.svelte.js';
	import type { PrivatePresentation } from './private';
	import { pinned, type AnswerState } from './page';
	import { privateBridge, publicHost } from './player';

	let {
		presentation,
		inviteId,
		member,
		onprompt,
		onexit
	}: {
		presentation: PrivatePresentation;
		inviteId?: string;
		member?: { account: string; initial: AnswerState };
		onprompt?: (signal: AbortSignal) => Promise<'deferred'>;
		onexit: () => void;
	} = $props();
	let runtime = $state.raw<Awaited<ReturnType<typeof publicHost>>>(null);
	const pointer = $derived(pinned(presentation.selection, presentation.did));
	let rsvp = $derived(member?.initial ?? null);
	let closed = false;
	let busy = false;
	function exit() {
		if (closed) return;
		closed = true;
		onexit();
	}
	const policy = $derived.by(() => {
		const { did, event, selection, key, space } = presentation;
		const viewer = member && { account: member.account, profile: user.profile, rsvp };
		return privateBridge(
			presentation,
			viewer ?? null,
			async (signal) => {
				if (!closed && !signal.aborted && !member && event === presentation.event && onprompt)
					return onprompt(signal);
				return 'deferred';
			},
			async (status, signal) => {
				if (
					closed ||
					busy ||
					!viewer ||
					viewer.account !== user.did ||
					viewer.rsvp?.status !== rsvp?.status ||
					event !== presentation.event
				)
					throw new Error('Reload this event.');
				busy = true;
				try {
					const { answerInvitationPage } = await import('../private-events/private-events.remote');
					signal.throwIfAborted();
					const saved = await answerInvitationPage({
						host: did,
						account: viewer.account,
						...event,
						page: selection,
						space,
						rkey: key,
						existing: !!viewer.rsvp,
						status
					});
					if (!closed) rsvp = status ? { status, rkey: key } : null;
					return saved ?? undefined;
				} finally {
					busy = false;
				}
			},
			inviteId
		) as TileAtproto;
	});
	onMount(() => {
		if (!pointer || (member && user.did !== member.account)) exit();
		else
			void publicHost(presentation.did, true)
				.catch(() => null)
				.then((result) => {
					if (closed) return;
					if (result && (pointer?.did === presentation.did || result.trustedPublisher))
						runtime = result;
					else exit();
				});
		return () => {
			closed = true;
			void runtime?.host.stopAll();
		};
	});
</script>

{#if runtime && pointer}
	<runtime.Player
		{pointer}
		host={runtime.host}
		pin
		allowFullscreen={false}
		title={presentation.value.name}
		onstop={() => queueMicrotask(exit)}
		{...{ atproto: policy, viewport: true, onerror: exit }}
	/>
{/if}
