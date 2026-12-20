<script lang="ts">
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
	// A small print-like composition from the URI, stable across renders and SSR.
	const seed = $derived(
		Array.from(event.uri).reduce(
			(n, c) => Math.imul(n ^ c.charCodeAt(0), 16777619) >>> 0,
			2166136261
		)
	);
	const palettes = [
		['#ff6735', '#431c34', '#ffe59a'],
		['#211cb0', '#b6ddff', '#ffd9ec'],
		['#ffd6dd', '#ba164c', '#fe6646'],
		['#25232c', '#e5fd64', '#f4eaff'],
		['#ffdc62', '#50213e', '#ff6640'],
		['#c5b7f9', '#381484', '#f95930']
	];
	const palette = $derived(palettes[(seed >>> 16) % palettes.length]);
	const pattern = $derived((seed >>> 14) % 4);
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
				<svg viewBox="0 0 240 240" class="size-full" aria-hidden="true" fill={palette[1]}>
					<rect width="240" height="240" fill={palette[0]} />
					{#if pattern === 0}
						<circle cx="120" cy="105" r="87" fill={palette[2]} />
						{#each Array(12).keys() as i (i)}<path
								d={`M-5 ${99 + i * 12} Q65 ${63 + i * 12} 123 ${102 + i * 11} T250 ${98 + i * 11} V251H-5Z`}
								fill={i % 2 ? palette[0] : palette[1]}
							/>{/each}
					{:else if pattern === 1}
						{#each Array(15).keys() as i (i)}<ellipse
								cx="120"
								cy="120"
								rx="103"
								ry={30 + (seed % 24)}
								stroke={palette[1]}
								stroke-width="2"
								fill="none"
								transform={`rotate(${i * 12} 120 120)`}
							/>{/each}
						<circle cx="120" cy="120" r="36" fill={palette[2]} /><circle cx="120" cy="120" r="12" />
					{:else if pattern === 2}
						{#each Array(12).keys() as i (i)}<ellipse
								cx="120"
								cy="68"
								rx="23"
								ry="54"
								transform={`rotate(${i * 30} 120 120)`}
							/>{/each}
						<circle cx="120" cy="120" r={31 + (seed % 24)} fill={palette[2]} />
					{:else}
						{#each Array(9).keys() as i (i)}<g
								transform={`translate(${(i % 3) * 80} ${Math.floor(i / 3) * 80})`}
								><circle cx="40" cy="40" r="40" fill={i % 2 ? palette[1] : palette[2]} /><circle
									cx="40"
									cy="40"
									r="13"
									fill={palette[0]}
								/></g
							>{/each}
					{/if}
				</svg>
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
