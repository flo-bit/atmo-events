<script lang="ts" module>
	export const styles = ['Swiss', 'Ticket', 'Editorial', 'Modular', 'Gig'] as const;
	const inks = [
		['#ff4924', '#201521', '#fff2bd'],
		['#2520aa', '#ffdfed', '#ff6138'],
		['#ffcee0', '#871139', '#f83c13'],
		['#29252c', '#ecff59', '#b99aff'],
		['#ffcf30', '#32172b', '#fc5026'],
		['#c4b8ff', '#341284', '#ff552a'],
		['#a8d7ff', '#142452', '#fc493a'],
		['#790a29', '#ffebbe', '#ff8895'],
		['#fff0cc', '#1d2434', '#3050ff']
	];
</script>

<script lang="ts">
	import { posterType } from './poster-type.js';
	let {
		event,
		variant
	}: {
		event: { uri: string; name?: unknown; startsAt: string };
		variant?: (typeof styles)[number];
	} = $props();
	const seed = $derived(
		Array.from(event.uri).reduce(
			(n, c) => Math.imul(n ^ c.charCodeAt(0), 16777619) >>> 0,
			2166136261
		)
	);
	const style = $derived(variant ?? styles[seed % styles.length]);
	const [paper, ink, accent] = $derived(
		inks[((seed >>> 16) + styles.indexOf(style) * 2) % inks.length]
	);
	const date = $derived(
		new Date(event.startsAt).toLocaleDateString('en-US', {
			month: 'short',
			day: '2-digit',
			year: 'numeric'
		})
	);
	// Public index records can be missing a valid name.
	const name = $derived(typeof event.name === 'string' ? event.name : '');
	const type = $derived(
		style === 'Gig'
			? posterType(name.toUpperCase(), 205, 158, true)
			: style === 'Ticket'
				? posterType(name, 162, 108)
				: style === 'Editorial'
					? posterType(name, 192, 132)
					: posterType(name, 214, 140)
	);
</script>

{#snippet title(x: number, y: number, centered = false)}
	<g text-anchor="middle" font-size={type.size}>
		{#each type.lines as line, i (i)}
			<text
				x={centered ? x : x + line.width / 2}
				y={y + type.size * 0.34 + (i - (type.lines.length - 1) / 2) * type.step}
				textLength={line.width}
				lengthAdjust="spacingAndGlyphs"
				direction="ltr"
				style="unicode-bidi:plaintext">{line.text}</text
			>
		{/each}
	</g>
{/snippet}

<svg
	viewBox="0 0 240 240"
	class="size-full"
	aria-hidden="true"
	fill={ink}
	font-family="Helvetica Neue, Arial, sans-serif"
	font-weight="900"
>
	<rect width="240" height="240" fill={paper} />
	{#if style === 'Swiss'}
		{@render title(12, 12 + (type.lines.length * type.step) / 2)}
		<path d="M14 174H153" stroke={ink} stroke-width="3" />
		<text x="13" y="195" font-size="16">{date.toUpperCase()}</text>
		{#each Array(6).keys() as i (i)}
			<rect x="186" y="158" width="13" height="78" transform={`rotate(${i * 30} 192.5 197)`} />
		{/each}
	{:else if style === 'Ticket'}
		<g transform="rotate(-8 120 120)">
			<rect x="29" y="23" width="189" height="205" rx="6" fill={accent} />
			<rect x="24" y="17" width="189" height="205" rx="6" />
			<g fill={paper}>
				<path d="M36 50H201V52H36Z" />
				<text x="36" y="42" font-size="16" font-family="monospace">{date.toUpperCase()}</text>
				<path d="M193 25L195 32L202 34L195 36L193 43L191 36L184 34L191 32Z" />
				{@render title(37, 111)}
				<circle cx="24" cy="173" r="9" /><circle cx="213" cy="173" r="9" />
				<path d="M32 173H205" stroke={paper} stroke-width="1.5" stroke-dasharray="4 3" />
				<path
					d="M37 198H201"
					stroke={paper}
					stroke-width="24"
					stroke-dasharray="2 1 4 2 1 2 3 1 1 1 1 3 2 2 5 1 1 2"
				/>
			</g>
		</g>
	{:else if style === 'Editorial'}
		<g fill="none" stroke={ink}>
			<rect x="9" y="9" width="222" height="222" rx="52" />
			<rect x="13" y="13" width="214" height="214" rx="48" />
			{#each Array(7).keys() as i (i)}<ellipse
					cx="120"
					cy="38"
					rx="39"
					ry="9"
					transform={`rotate(${i * 7 - 21} 120 38)`}
				/>{/each}
		</g>
		<g font-family="Times New Roman, serif" font-style="italic" font-weight="400">
			{@render title(120, 124, true)}
		</g>
		<text x="120" y="210" text-anchor="middle" font-size="11" letter-spacing="2"
			>{date.toUpperCase()}</text
		>
	{:else if style === 'Modular'}
		{#each Array(9).keys() as i (i)}
			<g
				transform={`translate(${(i % 3) * 80} ${Math.floor(i / 3) * 80}) rotate(${((seed >>> (i * 3)) % 4) * 90} 40 40)`}
			>
				{#if (seed >>> i) % 3 === 0}
					<circle cx="40" cy="40" r="40" /><circle cx="40" cy="40" r="19" fill={accent} />
				{:else if (seed >>> i) % 3 === 1}
					<path d="M0 0A80 80 0 0 1 80 80H0Z" /><path
						d="M0 40A40 40 0 0 1 40 80H0Z"
						fill={accent}
					/>
				{:else}
					<path d="M0 0H80V80H0Z" fill={accent} /><path d="M0 0H80L0 80Z" />
				{/if}
			</g>
		{/each}
	{:else}
		<g transform="rotate(-7 120 120)">
			<path d="M-10 14H250V35H-10Z M-10 205H250V226H-10Z" />
			<g fill={paper} font-size="15" text-anchor="middle" letter-spacing="2">
				<text x="120" y="30">★ ★ ★ ★ ★ ★ ★</text>
				<text x="120" y="221">{date.toUpperCase()}</text>
			</g>
			<g fill={accent} transform="translate(3 3)">{@render title(120, 120, true)}</g>
			<g stroke={ink} stroke-width={type.size * 0.026}>{@render title(120, 120, true)}</g>
		</g>
	{/if}
</svg>
