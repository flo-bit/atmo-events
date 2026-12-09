<script lang="ts">
	import { Button } from '@atmo-dev/kit';
	import { requestPermissions } from '@svelte-atproto/oauth/client';
	import {
		askedReturnTo,
		forgetAsked,
		rememberAsked
	} from '#lib/private-events/permissions-asked.js';

	// Asks the person's own server for what a feature kept in spaces needs, private events or groups,
	// and says so when it gave none.

	let {
		access,
		did,
		scopes,
		purpose,
		label,
		returnTo,
		remember = 'address',
		spacesServer = null,
		refusal = "Your server didn't give atmo permission for private events. It may not support them yet."
	}: {
		/** `ask` offers the button, `refused` says their server did not grant it. */
		access: 'ask' | 'refused';
		/** The signed-in person's DID, in the address the ask comes back to. */
		did: string;
		scopes: readonly string[];
		/** What granting it lets the person do here. */
		purpose: string;
		label: string;
		/** Where to come back to, when it isn't this address. */
		returnTo?: string;
		/** Where "they asked" is kept for the page they come back to. `tab` keeps the person's DID
		 *  out of the address, and comes back to this page's path alone. */
		remember?: 'address' | 'tab';
		spacesServer?: { url: string; host: string } | null;
		/** What their server's no means here; private events', the first to ask, unless given. */
		refusal?: string;
	} = $props();

	let busy = $state(false);
	let failure: string | null = $state(null);

	async function ask() {
		busy = true;
		failure = null;
		try {
			if (remember === 'tab') {
				rememberAsked(location.pathname, did);
				await requestPermissions([...scopes], { returnTo: location.pathname });
			} else {
				const back = returnTo ?? location.pathname + location.search;
				await requestPermissions([...scopes], { returnTo: askedReturnTo(back, did) });
			}
		} catch {
			if (remember === 'tab') forgetAsked();
			failure = 'That did not work. Try again.';
		} finally {
			busy = false;
		}
	}
</script>

{#snippet pointer()}
	{#if spacesServer}
		You can make an account at
		<!-- Another site's address, from this site's settings, so there is nothing to resolve. -->
		<!-- eslint-disable svelte/no-navigation-without-resolve -->
		<a
			href={spacesServer.url}
			rel="external noopener"
			class="text-accent-600 dark:text-accent-400 hover:underline">{spacesServer.host}</a
		><!-- eslint-enable svelte/no-navigation-without-resolve -->, which can, and sign in to atmo
		with it.
	{/if}
{/snippet}

<div
	class="rounded-ui border-base-200 dark:border-base-800 mt-4 border p-4"
	data-testid="grant-notice"
>
	{#if failure}<p role="alert" class="text-base-950 dark:text-base-50 mb-2 text-sm">
			{failure}
		</p>{/if}
	{#if access === 'ask'}
		<p class="text-base-700 dark:text-base-300 text-sm">{purpose}</p>
		<Button class="mt-3" disabled={busy} onclick={ask}>{label}</Button>
	{:else}
		<p class="text-base-700 dark:text-base-300 text-sm" role="status">{refusal}</p>
		{#if spacesServer}<p class="text-base-600 dark:text-base-400 mt-2 text-sm">
				{@render pointer()}
			</p>{/if}
		<Button class="mt-3" size="sm" variant="ghost" disabled={busy} onclick={ask}>Try again</Button>
	{/if}
</div>
