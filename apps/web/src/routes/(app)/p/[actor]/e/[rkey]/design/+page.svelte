<script lang="ts">
	import { user } from '#lib/atproto/auth.svelte.js';
	import InvitationDesign from '#lib/event-pages/InvitationDesign.svelte';
	let { data } = $props();
</script>

{#if user.did === data.did}
	{#key `${data.did}/${data.rkey}/${data.cid}`}
		<InvitationDesign {...data} />
	{/key}
{:else}
	<p class="p-6">Sign in as the host to design this invitation.</p>
{/if}
