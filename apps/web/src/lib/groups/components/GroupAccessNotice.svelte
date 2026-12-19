<script lang="ts">
	import SpacesAccessNotice from '#lib/components/SpacesAccessNotice.svelte';
	import { JOIN_SCOPES } from '../scopes';
	import type { GroupAccess } from '../permissions-asked';

	// The notice private events use (SpacesAccessNotice.svelte), in groups' words, for what a person's
	// sign-in needs for groups: joining groups, and reading those they are in, members-only events
	// too, with their own access.
	let {
		access,
		did,
		purpose = null,
		scopes = JOIN_SCOPES,
		label = 'Allow joining groups',
		refusal = "Your server did not give atmo permission to act for you in groups. Most servers can't yet: it takes spaces support, the part of atproto that keeps a group's members, and a private group, private. Without it you can't join a group here, or confirm you are in one.",
		spacesServer = null
	}: {
		access: GroupAccess;
		/** The signed-in person's DID, in the address the ask comes back to. */
		did: string;
		/** What granting it lets the person do on this page. */
		purpose?: string | null;
		/** What to ask their server for: joining, unless the page needs something else of it. */
		scopes?: readonly string[];
		label?: string;
		/** What their server's no means here. */
		refusal?: string;
		/** A PDS with spaces support to point at when their server says no. */
		spacesServer?: { url: string; host: string } | null;
	} = $props();
</script>

<SpacesAccessNotice
	{access}
	{did}
	{scopes}
	purpose="{purpose ??
		'To join groups and see the ones you are in, atmo asks your server to act for you in groups.'} Your server asks you first."
	{label}
	{refusal}
	{spacesServer}
/>
