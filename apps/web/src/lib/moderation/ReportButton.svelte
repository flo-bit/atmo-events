<script lang="ts">
	import { onMount } from 'svelte';
	import { Button, ReportDialog, type ReportSubmit } from '@atmo-dev/kit';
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
	let missing = $state(false);
	let uncertain = false;

	onMount(() => {
		if (!user.did || !reports) return;
		let active = true;
		void resumeReport(user.did, subject, reports.version).then((matches) => {
			if (active && matches && reports?.granted) open = true;
		});
		return () => {
			active = false;
		};
	});

	async function request() {
		if (!reports || !user.did) return;
		const attempt = await beginReport(user.did, subject, reports.version);
		try {
			await requestPermissions(reports.scope, {
				requirements: [reports.capability],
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
		const unconfirmed = {
			message: 'Delivery is uncertain. Check with the moderators before sending another report.'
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
				return;
			case 'permission':
				missing = true;
				return { message: 'Permission needed.' };
			case 'revoked':
			case 'session':
				return { message: 'Sign in again to send your report.', needsSignIn: true };
			case 'limited':
				return { message: 'Too many reports. Try again in an hour.' };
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
</script>

<Button variant="ghost" class={className} onclick={() => (open = true)}>{label}</Button>
<ReportDialog
	bind:open
	isLoggedIn={user.isLoggedIn}
	email={REPORT_EMAIL}
	subjectUrl={reportSubjectUrl(subject)}
	onsignin={() => atProtoLoginModalState.show()}
	{...reports
		? {
				permission: { granted: reports.granted && !missing, request, recipient: reports.recipient }
			}
		: {}}
	{submit}
/>
