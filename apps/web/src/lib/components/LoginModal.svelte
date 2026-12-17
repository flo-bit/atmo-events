<script lang="ts" module>
	function createModal(open = false) {
		const dialog = $state({
			open,
			/** Set by a group's "Sign in to join", for the sign-in it starts alone. */
			groups: false,
			show({ groups = false }: { groups?: boolean } = {}) {
				this.groups = groups;
				this.open = true;
			},
			hide() {
				this.open = false;
			}
		});
		return dialog;
	}
	export const atProtoLoginModalState = createModal();
</script>

<script lang="ts">
	import { login, signup } from '#lib/atproto/auth.svelte.js';
	import { LoginDialog, SignupPermissions, createActorSearch } from '@atmo-dev/kit';
	import { getLoginPermissions } from '#lib/atproto/settings.js';
	import { dropJoinIntent } from '#lib/groups/join-intent.js';
	import { page } from '$app/state';
	import { untrack } from 'svelte';

	// A viewport prompt belongs to one player session, not to the app-wide launcher.
	let { ondismiss }: { ondismiss?: () => void } = $props();
	const modal = untrack(() => (ondismiss ? createModal(true) : atProtoLoginModalState));
	const searchActors = createActorSearch();
	let meetingLogin = $derived(page.url.pathname === '/tools/meet');
	let context = $derived({
		meetings: meetingLogin,
		...(modal.groups ? { groups: true } : {})
	});
	let permissions = $derived(getLoginPermissions(context));
	// Signing up asks for the same permissions as logging in, so they are chosen first.
	let choosingSignup = $state(false);
	// A new dialog each time, so it never opens with an earlier attempt's error or choices.
	let signupRound = $state(0);
	// A Join pressed logged out on a group's page is kept only through the log-in it opens, signing up
	// from it included. Logged out with neither open, that log-in was closed, failed or left
	// unfinished: the press is forgotten, so no later log-in, by anyone, goes on with it.
	$effect(() => {
		if (modal.open || choosingSignup) return;
		if (!page.data?.did) dropJoinIntent();
		ondismiss?.();
	});
</script>

<LoginDialog
	bind:open={modal.open}
	{searchActors}
	persistRecentAccounts
	{permissions}
	login={async (handle, actor, options) => {
		try {
			await login(handle, { ...options, ...context, ...(actor ? { did: actor.did } : {}) });
		} catch (error) {
			// The dialog stays open after a failed attempt, so the press is forgotten now rather than
			// left for whoever logs in through it next.
			dropJoinIntent();
			throw error;
		}
		return true;
	}}
	signup={() => {
		modal.hide();
		signupRound++;
		choosingSignup = true;
	}}
/>
{#key signupRound}
	<SignupPermissions
		bind:open={choosingSignup}
		{permissions}
		signup={async (options) => {
			await signup({ ...options, ...context });
			return false;
		}}
	/>
{/key}
