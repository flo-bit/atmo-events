<script lang="ts">
	import { onMount } from 'svelte';
	import { Button, Icon, Modal } from '@atmo-dev/kit';
	import { ArrowLeft, Check, Eye, FolderOpen, Mail, Palette } from '@sketchyicons/svelte';
	import { requestPermissions } from '@svelte-atproto/oauth/client';
	import { notifyContrailOfUpdate } from '../contrail';
	import { privateEventPath } from '../private-events/ids';
	import { pinned, presetPublisher, publishScopes, type Choice, type PageRef } from './page';
	import { droppedFolder, readFolder, type Folder } from './folder';
	import { ownPages, presetPages, saveDesign, uploadPage } from './pages.remote';
	import { staticPreview } from './preview';
	import { SvelteSet } from 'svelte/reactivity';
	import LivePreview from './LivePreview.svelte';
	import LinkPreview from './LinkPreview.svelte';
	import { creatorAllowed } from './creators';
	import type { PreviewChange, PreviewImage, SavedPreview } from './preview-image';
	import { publicHost } from './player';
	import { previewPolicy, type PreviewDetails } from './preview-policy';

	let {
		did,
		rkey,
		privateEvent,
		details,
		cid,
		pin,
		linkPreview = null
	}: {
		did: string;
		rkey: string;
		privateEvent: boolean;
		details: PreviewDetails;
		cid: string;
		pin: PageRef | null;
		linkPreview?: SavedPreview | null;
	} = $props();
	const back = $derived(privateEvent ? privateEventPath(did, rkey) : `/p/${did}/e/${rkey}`);
	let current = $derived(pin);
	let version = $derived(cid);
	let selected = $derived(pin);
	let saved: SavedPreview | PreviewImage | null = $derived(linkPreview);
	let draft = $state.raw<PreviewChange>();
	let preparing = $state(false);
	let choices = $state<Choice[]>([]);
	let presets = $state<Choice[]>([]);
	let discovering = $state(true);
	const all = $derived([...presets, ...choices]);
	function isPreset(item: PageRef) {
		return did !== presetPublisher && pinned(item, did)?.did === presetPublisher;
	}
	let cursor = $state<string>();
	let allowed = $state<boolean>();
	let requesting = $state(false);
	const loadingTemplates = 'Loading templates…';
	let busy = $state(loadingTemplates);
	let message = $state('');
	let failure = $state('');
	let loadFailed = $state(false);
	let dragging = $state(false);
	let folder = $state.raw<Folder>();
	let folderDraft = $state.raw<PreviewChange>();
	let folderState = $state<'static' | 'loading' | 'live' | 'failed'>('static');
	function closeFolder() {
		folder = undefined;
		folderDraft = undefined;
		folderState = 'static';
		preparing = false;
		failure = '';
	}
	let picker = $state<HTMLInputElement>();
	let preview = $state(false);
	let previewRef = $state<PageRef>();
	let consent = $state(false);
	const policy = $derived(previewPolicy(did, rkey, version, privateEvent, details));
	let host: ReturnType<typeof publicHost> | undefined;
	function start() {
		return (host ??= publicHost(did, privateEvent, true));
	}
	const visible = new SvelteSet<Choice>();
	const failed = new SvelteSet<Choice>();
	const gallery = $derived(all.filter((item) => !privateEvent || item.artwork));
	const rows = $derived(all.filter((item) => privateEvent && !item.artwork));
	// Keep resident frames across scrolling, selection and modal/export work. The
	// public host reserves a ninth slot for one deliberate preview or export.
	const capacity = 8;
	const live = new SvelteSet<Choice>();
	const starting = new SvelteSet<Choice>();
	function priority(item: Choice) {
		return (
			Number(same(item, selected)) * 4 + Number(visible.has(item)) * 2 + Number(live.has(item))
		);
	}
	const wanted = $derived(
		privateEvent || folder
			? []
			: gallery
					.filter(
						(item) =>
							!failed.has(item) && (visible.has(item) || live.has(item) || same(item, selected))
					)
					.sort((a, b) => priority(b) - priority(a))
					.slice(0, capacity)
	);
	$effect(() => {
		const next = wanted.find((item) => !live.has(item));
		if (!next || starting.size >= 3) return;
		const timer = setTimeout(
			() => {
				for (const item of live) {
					if (!wanted.includes(item)) {
						live.delete(item);
						starting.delete(item);
					}
				}
				live.add(next);
				starting.add(next);
			},
			live.size ? 90 : 0
		);
		return () => clearTimeout(timer);
	});
	function observe(node: HTMLElement, item: Choice) {
		if (privateEvent) return;
		const observer = new IntersectionObserver(
			([entry]) => {
				if (entry.isIntersecting) visible.add(item);
				else visible.delete(item);
			},
			{ rootMargin: '80px 0px' }
		);
		observer.observe(node);
		return {
			destroy() {
				observer.disconnect();
				visible.delete(item);
				live.delete(item);
				starting.delete(item);
			}
		};
	}
	const showSelectedPreview = $derived(selected && !rows.some((item) => same(item, selected)));
	function showPreview(ref: PageRef) {
		previewRef = { uri: ref.uri, cid: ref.cid };
		unavailable = false;
		consent = !privateEvent;
		preview = true;
	}
	let unavailable = $state(false);
	const proof = $derived(folder && staticPreview(folder));
	const changed = $derived(!same(current, selected) || !!draft);
	const canPreview = $derived(
		!privateEvent && creatorAllowed(did) && pinned(selected, did) && policy
	);
	function same(a: PageRef | null, b: PageRef | null) {
		return a?.uri === b?.uri && a?.cid === b?.cid;
	}
	function title(ref: PageRef | null) {
		if (!ref) return 'Standard invitation';
		return all.find((item) => same(item, ref))?.name || ref.uri.split('/').pop();
	}
	function choose(item: PageRef | null, cancel = false) {
		if (!cancel && same(item, selected)) return;
		draft = undefined;
		preparing = false;
		selected = item ? { uri: item.uri, cid: item.cid } : null;
		message = failure = '';
	}
	async function load() {
		busy = loadingTemplates;
		loadFailed = false;
		try {
			const result = await ownPages({ did, cursor });
			choices = [
				...choices,
				...result.choices.filter((item) => !choices.some((other) => same(item, other)))
			];
			cursor = result.cursor;
			allowed = result.allowed;
		} catch {
			loadFailed = true;
		} finally {
			busy = '';
		}
	}
	onMount(() => {
		void load();
		if (did !== presetPublisher)
			void presetPages({ did })
				.then((items) => {
					presets = items.filter(isPreset);
				})
				.catch(() => {
					/* An optional public source must not block the host's own designs. */
				})
				.finally(() => (discovering = false));
		return () => {
			void host?.then((runtime) => runtime?.host.stopAll()).catch(() => {});
		};
	});
	async function allowPublishing() {
		if (allowed !== false || requesting || busy || preparing) return;
		requesting = true;
		failure = '';
		try {
			await requestPermissions(publishScopes, { returnTo: location.pathname });
		} catch {
			failure = 'Could not request permission.';
		} finally {
			requesting = false;
		}
	}
	async function openFolder(read: () => Promise<Folder>) {
		if (!allowed || busy || preparing || folder) return;
		busy = 'Reading folder…';
		message = failure = '';
		try {
			folder = await read();
			folderState = privateEvent ? 'static' : 'loading';
		} catch (e) {
			failure = e instanceof Error ? e.message : 'Could not open this folder.';
		} finally {
			if (picker) picker.value = '';
			busy = '';
		}
	}
	async function publish() {
		if (!folder || busy || preparing || !allowed) return;
		const source = folder;
		const reviewed = folderDraft;
		busy = 'Publishing…';
		failure = '';
		try {
			const item = await uploadPage({ did, ...source });
			if (folder !== source) return;
			choices = [item, ...choices];
			closeFolder();
			choose(item, true);
			if (
				reviewed &&
				!privateEvent &&
				policy &&
				creatorAllowed(did) &&
				pinned(item, did)?.did === did
			) {
				draft = reviewed;
				preparing = true;
			}
			message = 'Template published. Save to use it for this event.';
		} catch {
			failure = 'Could not publish. Check your files and permissions.';
		} finally {
			busy = '';
		}
	}
	async function save() {
		if (!changed || busy || folder || preparing) return;
		busy = 'Saving…';
		failure = message = '';
		try {
			const change = canPreview ? draft : undefined;
			// SvelteKit commands serialize File, not a bare Blob. Never send the source file.
			const update =
				change && 'image' in change
					? {
							mode: change.mode,
							image: new File([change.image], 'preview.png', { type: 'image/png' })
						}
					: change;
			version = await saveDesign({
				did,
				rkey,
				privateEvent,
				cid: version,
				pin: selected,
				...(update && { linkPreview: update })
			});
			if (change || !same(selected, current)) saved = change && 'image' in change ? change : null;
			draft = undefined;
			current = selected;
			message = 'Invitation saved.';
			if (!privateEvent) void notifyContrailOfUpdate(details.uri);
		} catch {
			failure = 'Could not save. Reload the event and check your permissions.';
		} finally {
			busy = '';
		}
	}
</script>

<!-- eslint-disable svelte/no-navigation-without-resolve -->
<div class="mx-auto w-full max-w-2xl px-5 pt-5 pb-12 sm:px-8 sm:pt-6">
	<a
		href={back}
		class="text-base-600 dark:text-base-400 inline-flex items-center gap-2 text-sm hover:underline"
		><Icon img={ArrowLeft} size={16} />Back to event</a
	>
	<h1 class="mt-4 text-3xl font-semibold tracking-tight">Design invitation</h1>
	<p class="text-base-500 mt-1 truncate">{details.value.name}</p>

	{#if folder}
		<div class="mt-7 space-y-4">
			<h2 class="text-lg font-semibold wrap-anywhere">{folder.name}</h2>
			{#if folderState === 'loading' || folderState === 'live'}
				<LivePreview
					{did}
					selection={folder}
					{policy}
					{start}
					onready={() => (folderState = 'live')}
					onfailure={() => (folderState = 'failed')}
				/>
				{#if folderState === 'loading'}<p role="status" class="text-sm">Loading preview…</p>{/if}
			{:else if proof}
				<iframe
					title="Static folder preview"
					class="border-base-200 h-80 w-full rounded-xl border bg-white"
					sandbox=""
					referrerpolicy="no-referrer"
					srcdoc={proof}
				></iframe>
				<p class="text-base-500 text-sm">Static preview. Scripts and network access are off.</p>
			{:else}
				<p class="text-sm">
					No static content. Review index.html below or include preview.webp for scripted designs.
				</p>
				<pre
					class="bg-base-100 dark:bg-base-800 max-h-52 overflow-auto rounded-xl p-4 text-xs">{new TextDecoder().decode(
						folder.files.find((file) => file.path === 'index.html')?.bytes.slice(0, 8000)
					)}</pre>
			{/if}
			{#if folderState === 'static'}
				<p class="text-sm">
					This folder’s code can send private event details, including the location and original
					cover image, to other services. Preview only if you trust it.
				</p>
				<Button disabled={!!busy} onclick={() => (folderState = 'loading')}
					>Preview with private details</Button
				>
			{:else if folderState === 'failed'}
				<p role="status" class="text-sm">Live preview unavailable.</p>
				<Button variant="secondary" disabled={!!busy} onclick={() => (folderState = 'loading')}
					>Retry live preview</Button
				>
			{/if}
			{#if !privateEvent && policy && creatorAllowed(did) && (folderState === 'live' || folderDraft || preparing)}
				<LinkPreview
					{did}
					selection={folder}
					{policy}
					{start}
					disabled={!!busy}
					saved={null}
					draft={folderDraft}
					onpending={(pending) => (preparing = pending)}
					onchange={(change) => (folderDraft = change)}
				/>
			{/if}
			<details class="text-sm">
				<summary class="cursor-pointer">Files to publish ({folder.files.length})</summary>
				<ul class="mt-2 max-h-44 overflow-auto">
					{#each folder.files as file (file.path)}<li>{file.path}</li>{/each}
				</ul>
			</details>
			<p class="text-sm">
				<strong>All files will be public</strong>, even after you remove the design. Leave out
				personal details and private event information.
			</p>
			<div class="flex flex-wrap gap-2">
				<Button disabled={!!busy || preparing} onclick={publish}>Publish template</Button>
				<Button variant="ghost" disabled={!!busy} onclick={closeFolder}>Cancel</Button>
			</div>
		</div>
	{:else}
		<div
			class="border-base-200 dark:border-base-800 mt-5 flex flex-wrap items-center gap-3 border-b pb-4"
		>
			<div
				class="bg-accent-50 text-accent-700 dark:bg-accent-950 dark:text-accent-300 flex size-14 items-center justify-center rounded-xl"
			>
				<Icon img={current ? Palette : Mail} size={28} />
			</div>
			<div class="min-w-0 flex-1">
				<p class="text-base-500 text-sm">Current design</p>
				<p class="truncate font-medium">{title(current)}</p>
				{#if current && isPreset(current)}<span class="text-base-500 text-xs"
						>Preset by atmo.rsvp</span
					>{/if}
				{#if current && !all.some((item) => same(current, item))}
					<details class="text-base-500 text-xs">
						<summary class="cursor-pointer">Pinned version</summary>
						<p class="break-all">{current.uri}<br />{current.cid}</p>
					</details>
				{/if}
			</div>
			{#if current}<Button
					size="sm"
					variant="secondary"
					disabled={!!busy}
					onclick={() => choose(null)}>Remove</Button
				>{/if}
		</div>
		{#if presets.length || (discovering && did !== presetPublisher)}
			<h2 class="mt-4 mb-3 font-semibold">
				Presets <span class="text-base-500 text-sm font-normal">by atmo.rsvp</span>
			</h2>
			{#if presets.length}
				{@render templates(presets)}
			{:else}
				<!-- Reserve the current eight slots while the independent sources race. -->
				<div class="grid grid-cols-2 gap-3 sm:gap-4" aria-hidden="true">
					{#each Array(capacity).keys() as i (i)}
						<div
							class="border-base-200 dark:border-base-700 overflow-hidden rounded-xl border pb-9"
						>
							<div class="bg-base-100 dark:bg-base-800 aspect-2/1"></div>
						</div>
					{/each}
				</div>
			{/if}
		{/if}
		<h2 class="mt-4 mb-3 font-semibold">Your templates</h2>
		{@render templates(choices)}
		{#snippet templates(items: Choice[])}
			{@const cards = gallery.filter((item) => items.includes(item))}
			{@const compact = rows.filter((item) => items.includes(item))}
			{#if cards.length}
				<div class="grid grid-cols-2 gap-3 sm:gap-4">
					{#each cards as item (item)}
						<div class="relative min-w-0" use:observe={item}>
							<button
								type="button"
								class="template border-base-200 hover:border-base-400 dark:border-base-700 relative block w-full overflow-hidden rounded-xl border text-left"
								disabled={!!busy && busy !== loadingTemplates}
								aria-pressed={same(item, selected)}
								aria-label={failed.has(item)
									? `${item.name}. Preview unavailable. Select to retry.`
									: item.name}
								onclick={() => {
									failed.delete(item);
									choose(item);
								}}
							>
								{#if privateEvent && item.artwork}<img
										src={item.artwork}
										loading="lazy"
										alt=""
										referrerpolicy="no-referrer"
										class="aspect-2/1 w-full object-cover"
										onerror={() => (item.artwork = undefined)}
									/>{:else}
									<span
										class="bg-base-100 text-base-500 dark:bg-base-800 flex aspect-2/1 items-center justify-center text-xs"
									>
										{#if failed.has(item)}Preview unavailable. Retry
										{:else if !wanted.includes(item) && live.size === capacity}Select to preview
										{/if}
									</span>
								{/if}
								<span class="block truncate py-2 pr-9 pl-3 text-sm font-medium">{item.name}</span>
								{#if same(item, selected)}<span
										class="bg-accent-600 absolute right-2 bottom-2 rounded-full p-1 text-white"
										><Icon img={Check} size={14} /></span
									>{/if}
							</button>
							{#if live.has(item)}
								<div
									class="pointer-events-none absolute inset-x-px top-px aspect-2/1 overflow-hidden rounded-t-[11px]"
								>
									<LivePreview
										{did}
										selection={item}
										{policy}
										{start}
										small
										onready={() => starting.delete(item)}
										onfailure={() => {
											starting.delete(item);
											live.delete(item);
											failed.add(item);
										}}
									/>
								</div>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
			{#if compact.length}
				<div class="mt-3 space-y-1">
					{#each compact as item (item)}
						<div class="flex items-center gap-2">
							<button
								type="button"
								class="template hover:bg-base-100 dark:hover:bg-base-800 flex min-w-0 flex-1 items-center gap-2 rounded-lg border border-transparent px-3 py-2 text-sm font-medium"
								disabled={!!busy}
								aria-pressed={same(item, selected)}
								onclick={() => choose(item)}
							>
								<Icon img={same(item, selected) ? Check : Mail} size={16} />
								<span class="truncate">{item.name}</span>
							</button>
							<Button
								variant="ghost"
								size="sm"
								disabled={!!busy || preparing}
								onclick={() => showPreview(item)}><Icon img={Eye} size={16} /> Preview</Button
							>
						</div>
					{/each}
				</div>
			{/if}
		{/snippet}
		{#if allowed && !choices.length && !busy && !loadFailed && !cursor}
			<p class="text-base-500 mb-3 text-sm">No templates yet.</p>
		{/if}
		{#if loadFailed}<p role="alert" class="text-sm">Could not load templates.</p>{/if}
		{#if cursor || loadFailed}<Button variant="ghost" disabled={!!busy} onclick={load}
				>{loadFailed ? 'Retry' : 'Load more'}</Button
			>{/if}
		{@render selectionActions()}
		{#if allowed}
			<button
				type="button"
				disabled={!!busy || preparing}
				class="drop border-base-300 dark:border-base-700 hover:bg-base-50 dark:hover:bg-base-900 mt-4 flex w-full flex-col items-center gap-1 rounded-xl border border-dashed px-3 py-5 text-sm"
				class:dragging
				onclick={() => picker?.click()}
				ondragover={(e) => {
					e.preventDefault();
					dragging = true;
				}}
				ondragleave={() => (dragging = false)}
				ondrop={(e) => {
					e.preventDefault();
					dragging = false;
					const items = e.dataTransfer?.items;
					const root = items?.length === 1 ? items[0].webkitGetAsEntry?.() : null;
					void openFolder(() => droppedFolder(root));
				}}
			>
				<Icon img={FolderOpen} size={24} />
				<span
					>Drop a folder or <span class="text-accent-700 dark:text-accent-300 font-medium"
						>choose one</span
					></span
				>
				<span class="text-base-500 text-xs">Include index.html · Up to 10 MB</span>
			</button>
		{:else if allowed === false}
			<section class="border-base-200 dark:border-base-800 mt-6 space-y-3 rounded-xl border p-5">
				<h2 class="text-xl font-semibold">We need more permissions to add a custom event page</h2>
				<p class="text-base-600 dark:text-base-400 text-sm">
					Allow atmo.rsvp to upload files and publish templates on your account.
				</p>
				<Button disabled={!!busy || preparing || requesting} onclick={allowPublishing}>
					{requesting ? 'Requesting permission…' : 'Allow publishing'}
				</Button>
			</section>
		{/if}
		{#snippet selectionActions()}
			{#if changed || showSelectedPreview || selected}
				<div class="mt-4 space-y-3">
					{#if selected && canPreview}
						{#key selected}
							<LinkPreview
								{did}
								selection={selected}
								policy={canPreview}
								{start}
								disabled={!!busy}
								saved={same(current, selected) ? saved : null}
								{draft}
								onpending={(pending) => {
									preparing = pending;
									if (pending) failure = message = '';
								}}
								onchange={(change) => {
									draft = change;
									failure = message = '';
								}}
							/>
						{/key}
					{/if}
					{#if changed && !selected}<p class="font-medium">
							Switch to the standard invitation?
						</p>{/if}
					{#if privateEvent && selected}<p class="text-sm">
							{isPreset(selected) ? 'This atmo.rsvp preset' : 'This template'} can share private details,
							including the original cover image and each viewer’s RSVP. Only use designs you trust.
						</p>{/if}
					<div class="flex flex-wrap gap-2">
						{#if showSelectedPreview}<Button
								variant="secondary"
								disabled={!!busy || preparing}
								onclick={() => selected && showPreview(selected)}
								><Icon img={Eye} size={16} /> Preview</Button
							>{/if}
						{#if changed}
							<Button disabled={!!busy || preparing} onclick={save}
								>{!selected
									? 'Save removal'
									: same(current, selected)
										? 'Save preview'
										: current
											? 'Replace design'
											: 'Save design'}</Button
							>
							<Button variant="ghost" disabled={!!busy} onclick={() => choose(current, true)}
								>Cancel</Button
							>
						{/if}
					</div>
				</div>
			{/if}
		{/snippet}
	{/if}
	{#if allowed}
		<input
			type="file"
			hidden
			webkitdirectory
			multiple
			bind:this={picker}
			onchange={() => {
				const files = picker?.files;
				if (files?.length) void openFolder(() => readFolder(files));
			}}
		/>
	{/if}
	{#if failure}<p class="mt-3 text-sm" role="alert">{failure}</p>{/if}
	{#if busy || message}<p class="mt-3 text-sm" role="status">
			{busy || message}
		</p>{/if}
</div>
<!-- eslint-enable svelte/no-navigation-without-resolve -->
<svelte:head><meta name="referrer" content="no-referrer" /></svelte:head>
<Modal bind:open={preview} title={previewRef ? `Preview ${title(previewRef)}` : 'Preview'}>
	{#if unavailable}<p role="status">
			Preview unavailable. Check that this version is still published.
		</p>
	{:else if preview && previewRef}
		{#if privateEvent && !consent}
			<p class="mb-4 text-sm">
				{isPreset(previewRef) ? 'This atmo.rsvp preset' : 'This template'} can send your private event
				details, including the location and original cover image, to other services. Preview only if you
				trust it.
			</p>
			<Button onclick={() => (consent = true)}>Preview with private details</Button>
		{:else}
			<LivePreview
				{did}
				selection={previewRef}
				{policy}
				{start}
				onfailure={() => (unavailable = true)}
			/>
		{/if}
	{/if}
	<Button variant="ghost" onclick={() => (preview = false)}>Close preview</Button>
</Modal>

<style>
	.template[aria-pressed='true'],
	.dragging {
		border-color: var(--color-accent-500);
		box-shadow: 0 0 0 1px var(--color-accent-500);
	}
	.template[aria-pressed='true'] {
		background: color-mix(in srgb, var(--color-accent-500) 12%, transparent);
	}
	.drop > :global(*) {
		pointer-events: none;
	}
</style>
