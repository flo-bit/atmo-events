<script lang="ts">
	import { onMount } from 'svelte';
	import {
		Button,
		Modal,
		ReportDialog,
		Textarea,
		type ReportReasonType,
		type ReportSubmit
	} from '@atmo-dev/kit';
	import { isHttpError } from '@sveltejs/kit';
	import { invalidateAll } from '$app/navigation';
	import { requestPermissions } from '@svelte-atproto/oauth/client';
	import { submitReport, sendGroupReport } from './reports.remote';
	import { user } from '#lib/atproto/auth.svelte.js';
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import { beginReport, resumeReport } from './report-return';
	import {
		REPORT_EMAIL,
		reportSubjectUrl,
		reportErrorMessage,
		type ReportSubject
	} from './reporting';

	let {
		subject,
		label = 'Report',
		class: className
	}: { subject: ReportSubject; label?: string; class?: string } = $props();
	let open = $state(false);
	const reports = $derived(user.reporting);
	const isDirect = $derived(!!reports && reports.mode === 'direct');
	let missing = $state(false);
	let uncertain = false;

	// Direct-mode dialog state (retains the same report UI with truthful submitted vs delivered
	// and reconsent copy for reporter-PDS Spaces intake).
	let reasonType = $state<ReportReasonType>('com.atproto.moderation.defs#reasonSpam');
	let reason = $state('');
	let pending = $state(false);
	let requesting = $state(false);
	let requestError = $state('');
	let requestNeedsSignIn = $state(false);
	let message = $state('');
	let submitted = $state(false);
	let needsSignIn = $state(false);
	let generation = 0;
	let requestGeneration = 0;
	const id = $props.id();

	const subjectUrl = $derived(reportSubjectUrl(subject));
	const emailBody = $derived(
		encodeURIComponent(`Event or account: ${subjectUrl}\n\nReason: ${reason.trim()}`)
	);
	const recipient = $derived(
		reports && /^@[a-z0-9.-]+$/i.test(reports.recipient) ? reports.recipient : 'the moderators'
	);
	const needsPermission = $derived(user.isLoggedIn && !!reports && (!reports.granted || missing));
	const directDescription = $derived.by(() => {
		if (!user.isLoggedIn) return undefined;
		if (needsPermission) {
			return `This app needs permission on your account provider to save private reports for ${recipient} in your account. Continuing requests access without sending a report.`;
		}
		return `Your report is saved privately on your account provider for ${recipient} to review.`;
	});

	$effect(() => {
		void subjectUrl;
		void recipient;
		generation += 1;
		reasonType = 'com.atproto.moderation.defs#reasonSpam';
		reason = '';
		pending = false;
		message = '';
		submitted = false;
		needsSignIn = false;
		requestGeneration += 1;
		requestError = '';
		requestNeedsSignIn = false;
	});

	$effect(() => {
		if (!open) {
			generation += 1;
			reasonType = 'com.atproto.moderation.defs#reasonSpam';
			reason = '';
			pending = false;
			message = '';
			submitted = false;
			needsSignIn = false;
			requestGeneration += 1;
			requestError = '';
			requestNeedsSignIn = false;
		}
	});

	onMount(() => {
		if (!user.did || !reports) return;
		let active = true;
		void resumeReport(user.did, subject, reports.version).then((matches) => {
			if (!active || !matches || !reports) return;
			if (reports.granted) {
				open = true;
			} else if (reports.mode === 'direct') {
				open = true;
				requestError =
					'Your account provider did not grant reporting permission. It may not support private Spaces yet, or permission was declined. Try again or report by email.';
			}
		});
		return () => {
			active = false;
		};
	});

	function signIn() {
		open = false;
		atProtoLoginModalState.show();
	}

	async function request() {
		if (!reports || !user.did) return;
		const attempt = await beginReport(user.did, subject, reports.version);
		try {
			await requestPermissions(reports.scope, {
				...(reports.mode === 'service' ? { requirements: [reports.capability] } : {}),
				returnTo: attempt.returnTo
			});
			// No navigation: the grant may already have changed in another tab.
			await invalidateAll();
			if (!reports?.granted) throw new Error('Permission unavailable');
			missing = false;
		} finally {
			attempt.clear();
		}
	}

	async function requestDirectPermission() {
		if (!open || !reports || !needsPermission || requesting) return;
		const current = ++requestGeneration;
		requesting = true;
		requestError = '';
		requestNeedsSignIn = false;
		try {
			await request();
		} catch (cause) {
			if (current !== requestGeneration) return;
			const err = cause as { message?: string; code?: string } | null;
			if (err?.message?.includes('permission_history_unavailable')) {
				requestError =
					'Your current sign-in cannot be updated for reporting. Sign in again to continue, or report by email.';
				requestNeedsSignIn = true;
			} else if (err?.code === 'invalid_scope' || err?.message?.includes('invalid_scope')) {
				requestError =
					'Your account provider did not accept private Spaces reporting permission. Report by email instead.';
			} else {
				requestError = 'Could not request permission. Try again or report by email.';
			}
		} finally {
			requesting = false;
		}
	}

	const submit: ReportSubmit = async (input) => {
		if (reports === null)
			return { message: 'Reporting is unavailable right now. Reload this page.' };
		if (!reports) {
			try {
				await submitReport({ subject, ...input });
			} catch (cause) {
				return { message: reportErrorMessage(cause), needsSignIn: isHttpError(cause, 401) };
			}
			return;
		}
		const viewer = user.did;
		if (!viewer) return { message: 'Sign in again to report.', needsSignIn: true };
		if (!reports.granted || missing) return { message: 'Permission needed.' };
		const direct = reports.mode === 'direct';
		const unconfirmed = {
			message: direct
				? 'Submission is uncertain. Your account provider may have saved the report. Check before sending another report, or report by email.'
				: 'Delivery is uncertain. Check with the moderators before sending another report.'
		};
		if (uncertain) return unconfirmed;
		uncertain = true;
		const result = await sendGroupReport({
			viewer,
			version: reports.version,
			subject,
			...input
		}).catch(() => 'uncertain');
		uncertain = result === 'uncertain';
		switch (result) {
			case 'sent':
			case 'submitted':
				return;
			case 'permission':
				missing = true;
				return { message: 'Permission needed.' };
			case 'revoked':
			case 'session':
				return {
					message: direct
						? 'Sign in again to submit your report.'
						: 'Sign in again to send your report.',
					needsSignIn: true
				};
			case 'unsupported':
				return {
					message:
						'Your account provider does not support private Spaces reporting yet. Report by email instead.'
				};
			case 'limited':
				return {
					message: direct
						? 'Too many reports. Try again later or report by email.'
						: 'Too many reports. Try again in an hour.'
				};
			case 'changed':
				return { message: 'Reporting has changed. Reload this page.' };
			case 'invalid':
				return { message: 'Check the report details and try again.' };
			case 'unavailable':
				return { message: 'Reporting is unavailable right now. Try again later.' };
			default:
				return unconfirmed;
		}
	};

	async function sendDirect(event: SubmitEvent) {
		event.preventDefault();
		if (!open || pending || !user.isLoggedIn || needsPermission || submitted) return;
		const current = ++generation;
		pending = true;
		message = '';
		needsSignIn = false;
		try {
			const failure = await submit({
				reasonType,
				...(reason.trim() ? { reason: reason.trim() } : {})
			});
			if (current !== generation) return;
			if (failure) {
				message = failure.message;
				needsSignIn = failure.needsSignIn ?? false;
			} else {
				submitted = true;
			}
		} catch {
			if (current === generation) {
				message = 'Report could not be submitted. Try again or report by email.';
			}
		} finally {
			if (current === generation) pending = false;
		}
	}
</script>

{#snippet email(label: string)}
	<a class="underline" href="mailto:{REPORT_EMAIL}?subject=Content%20report&body={emailBody}"
		>{label}</a
	>
{/snippet}

<Button variant="ghost" class={className} onclick={() => (open = true)}>{label}</Button>
{#if isDirect}
	<Modal
		bind:open
		title="Report"
		description={directDescription}
		dismissible={!pending && !requesting}
		class="max-w-md wrap-anywhere"
	>
		{#if requesting}
			<p role="status">Requesting access…</p>
		{:else if !user.isLoggedIn}
			<div class="space-y-4">
				<p>
					Sign in to report directly, or email
					{@render email(REPORT_EMAIL)}. Please include a link to the event or account and your
					reason for reporting.
				</p>
				<Button onclick={signIn}>Sign in</Button>
			</div>
		{:else if submitted}
			<p role="status" class="mb-4">
				Report submitted. Your account provider saved it for {recipient}. Delivery to the moderators
				happens in the background and is not confirmed here.
			</p>
			<Button onclick={() => (open = false)}>Done</Button>
		{:else if needsPermission}
			{#if requestError}
				<div class="mb-4 space-y-2 text-sm">
					<p role="alert">{requestError}</p>
					{@render email(`Email ${REPORT_EMAIL} instead`)}
					{#if requestNeedsSignIn}
						<Button variant="ghost" onclick={signIn}>Sign in again</Button>
					{/if}
				</div>
			{/if}
			<div class="flex flex-wrap justify-end gap-2">
				<Button variant="ghost" onclick={() => (open = false)}>Cancel</Button>
				{#if !requestNeedsSignIn}
					<Button onclick={requestDirectPermission}>Continue</Button>
				{/if}
			</div>
		{:else}
			<form onsubmit={sendDirect} class="space-y-4">
				<label for={`${id}-reason`} class="block text-sm">Reason</label>
				<select
					id={`${id}-reason`}
					bind:value={reasonType}
					disabled={pending}
					class="rounded-ui border-base-300 bg-base-100/75 text-base-950 focus-visible:border-accent-700 focus-visible:outline-accent-700 dark:border-base-800 dark:bg-base-975 dark:text-base-50 dark:focus-visible:border-accent-300 dark:focus-visible:outline-accent-300 block min-h-11 w-full min-w-0 border px-3 py-2.5 text-base leading-normal focus-visible:outline-2 focus-visible:-outline-offset-1 disabled:cursor-not-allowed disabled:opacity-45 sm:text-sm"
				>
					<option value="com.atproto.moderation.defs#reasonSpam">Spam</option>
					<option value="com.atproto.moderation.defs#reasonViolation"
						>Harmful or illegal content</option
					>
					<option value="com.atproto.moderation.defs#reasonOther">Other</option>
				</select>
				<label for={`${id}-details`} class="block text-sm">Details (optional)</label>
				<Textarea
					id={`${id}-details`}
					bind:value={reason}
					maxlength={2000}
					rows={4}
					disabled={pending}
				/>
				{#if message}
					<div class="space-y-2 text-sm">
						<p role="alert">{message}</p>
						{@render email(`Email ${REPORT_EMAIL} instead`)}
						{#if needsSignIn}<Button variant="ghost" onclick={signIn}>Sign in again</Button>{/if}
					</div>
				{/if}
				<Button type="submit" disabled={pending}>{pending ? 'Submitting…' : 'Send report'}</Button>
			</form>
		{/if}
	</Modal>
{:else}
	<ReportDialog
		bind:open
		isLoggedIn={user.isLoggedIn}
		email={REPORT_EMAIL}
		{subjectUrl}
		onsignin={() => atProtoLoginModalState.show()}
		permission={reports
			? { granted: reports.granted && !missing, request, recipient: reports.recipient }
			: undefined}
		{submit}
	/>
{/if}
