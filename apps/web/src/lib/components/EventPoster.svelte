<script lang="ts">
	import { EventCoverArt } from '@atmo-dev/kit/events';
	import { coverAccent } from './cover-accent.js';
	import { Icon } from '@atmo-dev/kit';
	import { LockKeyhole } from '@sketchyicons/svelte';
	import {
		eventUrl,
		getCDNImageBlobUrl,
		getEventExternalImage,
		getEventThumbnail,
		type FlatEventRecord
	} from '@atmo-dev/kit/events-data';
	import { pictureUrl } from '#lib/private-events/pictures.js';
	import { privateNoteId } from '#lib/private-events/describe-link.js';
	import type { PrivateLink } from '#lib/private-events/your-events.js';

	let {
		event,
		actor,
		link,
		avatars = []
	}: { event: FlatEventRecord; actor?: string; link?: PrivateLink; avatars?: string[] } = $props();
	const image = $derived.by(() => {
		if (link?.group) return null;
		const media = getEventThumbnail(event.media) ?? event.media?.find((m) => m.role === 'header');
		if (media?.content) {
			const url = (link ? pictureUrl(event.rkey) : getCDNImageBlobUrl)({
				did: event.did,
				blob: media.content
			});
			if (url) return { url, alt: media.alt ?? '' };
		}
		return link ? null : getEventExternalImage(event);
	});
	// Keep automatic artwork stable across edits. Host-selected presets arrive
	// as images and take precedence, just like uploaded artwork.
	const designs = ['plain', 'modular', 'geometric', 'waves', 'gradient'] as const;
	function fallbackDesign(uri: string) {
		let hash = 0;
		for (let i = 0; i < uri.length; i++) hash = (hash * 31 + uri.charCodeAt(i)) | 0;
		return designs[(hash >>> 0) % designs.length];
	}
	let broken = $state<string>();
	const date = $derived(new Date(event.startsAt));
	const location = $derived.by(() => {
		const locations = Array.isArray(event.locations) ? event.locations : [];
		const city = locations.find((l) => typeof l?.locality === 'string')?.locality;
		const venue = locations.find((l) => typeof l?.name === 'string' && !l.uri)?.name;
		const place = [...new Set([venue, city].filter(Boolean))].join(', ');
		return (
			place ||
			(event.mode?.endsWith('virtual')
				? 'Online'
				: event.mode?.endsWith('hybrid')
					? 'Hybrid'
					: event.mode?.endsWith('inperson')
						? 'In person'
						: '')
		);
	});
	const note = $derived(link ? privateNoteId(event.uri) : undefined);
</script>

<div
	data-testid={link ? (link.group ? 'your-members-only-event' : 'your-private-event') : undefined}
	class="min-w-0"
>
	<!-- The hostname and route for a granted private item come from its server view. -->
	<!-- eslint-disable svelte/no-navigation-without-resolve -->
	<a
		href={link?.href ?? eventUrl(event, actor)}
		aria-describedby={note}
		class="group block rounded-xl outline-offset-4"
	>
		<!-- eslint-enable svelte/no-navigation-without-resolve -->
		<div
			class="bg-base-200 dark:bg-base-800 relative aspect-square overflow-hidden rounded-2xl motion-safe:transition-transform motion-safe:group-hover:-translate-y-0.5"
		>
			{#if image}
				<img
					src={image.url}
					alt={image.alt}
					loading="lazy"
					referrerpolicy="no-referrer"
					class="size-full object-cover"
					hidden={broken === image.url}
					onerror={() => (broken = image?.url)}
				/>
			{/if}
			{#if !image || broken === image.url}
				{@const design = fallbackDesign(event.uri)}
				<!-- Crop Waves to the pattern rather than leaving space for a headline. -->
				<div class={design === 'waves' ? 'size-full origin-bottom scale-200' : 'size-full'}>
					<EventCoverArt seed={event.uri} {design} accent={coverAccent(event)} />
				</div>
			{/if}
		</div>
		<time
			datetime={event.startsAt}
			class="text-accent-700 dark:text-accent-300 mt-3 block text-sm font-semibold"
			>{date.toLocaleDateString('en-US', {
				weekday: 'short',
				month: 'short',
				day: 'numeric',
				...(date.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {})
			})} · {date.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</time
		>
		<h3 class="mt-1 line-clamp-2 text-lg leading-tight font-semibold tracking-tight break-words">
			{event.name}
		</h3>
		{#if link}<p id={note} class="text-base-600 dark:text-base-400 mt-1 text-sm">
				<Icon img={LockKeyhole} size={13} class="mr-1 inline align-[-2px]" />{link.group
					? `Members-only event · ${link.group.name}`
					: 'Private event'}
			</p>{/if}
		{#if location}<p
				class="text-base-600 dark:text-base-400 mt-1 truncate text-sm"
				title={location}
			>
				{location}
			</p>{/if}
		{#if !link && event.rsvpExpected !== false && event.rsvpsGoingCount}
			<div class="text-base-600 dark:text-base-400 mt-2 flex items-center gap-2 text-sm">
				{#if avatars.length}<div class="flex -space-x-2">
						{#each avatars as src, i (i)}<img
								{src}
								alt=""
								loading="lazy"
								class="border-base-50 dark:border-base-925 size-6 rounded-full border-2 object-cover"
							/>{/each}
					</div>{/if}
				{event.rsvpsGoingCount} going
			</div>
		{/if}
	</a>
</div>
