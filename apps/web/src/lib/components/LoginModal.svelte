<script lang="ts" module>
	export const atProtoLoginModalState = $state({
		open: false,
		show() {
			this.open = true;
		},
		hide() {
			this.open = false;
		}
	});
</script>

<script lang="ts">
	import { login, signup } from '#lib/atproto/auth.svelte.js';
	import { LoginDialog, SignupPermissions, createActorSearch } from '@atmo-dev/kit';
	import { getLoginPermissions } from '#lib/atproto/settings.js';
	import { page } from '$app/state';
	const searchActors = createActorSearch();
	let meetingLogin = $derived(page.url.pathname === '/tools/meet');
	let permissions = $derived(getLoginPermissions({ meetings: meetingLogin }));
	// Signing up asks for the same permissions as logging in, so they are chosen first.
	let choosingSignup = $state(false);
	// A new dialog each time, so it never opens with an earlier attempt's error or choices.
	let signupRound = $state(0);
</script>

<LoginDialog
	bind:open={atProtoLoginModalState.open}
	{searchActors}
	persistRecentAccounts
	{permissions}
	login={async (handle, _actor, options) => {
		await login(handle, { ...options, meetings: meetingLogin });
		return true;
	}}
	signup={() => {
		atProtoLoginModalState.hide();
		signupRound++;
		choosingSignup = true;
	}}
/>
{#key signupRound}
	<SignupPermissions
		bind:open={choosingSignup}
		{permissions}
		signup={async (options) => {
			await signup({ ...options, meetings: meetingLogin });
			return false;
		}}
	/>
{/key}
