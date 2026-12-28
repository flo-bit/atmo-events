<script lang="ts">
	import { atProtoLoginModalState } from '#lib/components/LoginModal.svelte';
	import { user, logout, resumeLogin } from '#lib/atproto/auth.svelte.js';
	import {
		Avatar,
		Menu as AccountMenu,
		MenuItem,
		IconRail,
		IconButton,
		Icon,
		Button
	} from '@atmo-dev/kit';
	import {
		House,
		CalendarDays,
		LogOut,
		UserRound,
		QrCode,
		Search,
		Plus,
		LogIn,
		Settings,
		X,
		Menu,
		Users
	} from '@sketchyicons/svelte';
	import { page } from '$app/state';
	import { afterNavigate } from '$app/navigation';
	import { resolve } from '$app/paths';
	import { ModeWatcher } from 'mode-watcher';
	import { onMount, setContext } from 'svelte';
	import LoginModal from '#lib/components/LoginModal.svelte';
	import AppFooter from '#lib/components/AppFooter.svelte';

	let { children } = $props();
	let navigationOpen = $state(false);
	// Keep the route mounted on failure so a confirmed RSVP survives native fallback.
	let viewport = $derived(
		!!page.data.eventViewport && !page.error && !page.url.searchParams.has('native')
	);
	setContext('event-shell', {
		get viewport() {
			return viewport;
		},
		fallback() {
			viewport = false;
		}
	});
	// One line about signing in or out, until the next page.
	let notice = $state<{ text: string; alert: boolean } | null>(null);

	afterNavigate(({ shallow, type }) => {
		if (shallow && type === 'goto') return;

		// Not on arrival: that is when a sign-in's line appears.
		if (type !== 'enter') notice = null;
		navigationOpen = false;
	});

	// Signing out can fail (offline, session storage unreachable): they are then still signed in.
	async function signOut() {
		notice = null;
		try {
			await logout();
		} catch {
			notice = { text: 'Could not sign out. Try again.', alert: true };
		}
	}

	// Show failed or reduced sign-ins on the host, never in the invitation frame.
	onMount(async () => {
		const arrived = await resumeLogin(new URL(location.href), user.isLoggedIn, {
			invitation: viewport
		});
		if (arrived) notice = arrived;
	});

	$effect(() => {
		if (!viewport || !notice) return;
		const timer = setTimeout(() => (notice = null), 12000);
		return () => clearTimeout(timer);
	});

	let path = $derived(page.url.pathname);
	// Profiles, event details and tools use their own page heading.
	let hideBrand = $derived(path.startsWith('/p/') || path.startsWith('/tools/'));
	let description = $derived(
		page.data.pageDescription ?? 'Discover and attend events for the open social web.'
	);
	let ogImage = $derived(page.data.ogImage ?? `${page.url.origin}/og.png`);
</script>

<ModeWatcher />
{#if !viewport}
	<a
		href="#app-main"
		class="rounded-ui bg-base-50 dark:bg-base-925 text-accent-700 dark:text-accent-300 sr-only fixed top-3 left-4 z-50 p-3 focus:not-sr-only sm:left-20"
		>Skip to content</a
	>
	<IconRail
		id="event-navigation"
		label="Event navigation"
		mobile="drawer"
		bind:open={navigationOpen}
		items={[
			{ label: 'Home', icon: House, href: '/', active: path === '/' },
			{ label: 'Search', icon: Search, href: '/search', active: path === '/search' },
			...(user.isLoggedIn
				? [
						{
							label: 'My events',
							icon: CalendarDays,
							href: '/my-events',
							active: path === '/my-events'
						}
					]
				: []),

			...(page.data.groupsEnabled
				? [{ label: 'Groups', icon: Users, href: '/groups', active: path.startsWith('/groups') }]
				: []),

			{
				label: 'Create event',
				icon: Plus,
				// Signed out, it asks to sign in first and comes back to this page, as before.
				...(user.isLoggedIn
					? { href: resolve('/(app)/create') }
					: { onclick: () => atProtoLoginModalState.show() }),
				active: path === '/create',
				primary: true
			}
		]}
	>
		{#snippet footer({ expanded, close })}
			<div class={expanded ? 'grid gap-1' : 'flex flex-col items-center gap-3'}>
				{#if user.isLoggedIn}
					<Button
						href={resolve('/(app)/settings')}
						variant="ghost"
						title="Settings"
						aria-current={path === '/settings' ? 'page' : undefined}
						onclick={close}
						class={expanded ? 'min-h-11 w-full justify-start gap-3 px-3 text-sm' : 'size-11 p-0'}
					>
						<Icon img={Settings} size={22} />
						<span class={expanded ? '' : 'sr-only'}>Settings</span>
					</Button>
					{@const name = user.profile?.displayName || user.profile?.handle || user.did || 'Account'}
					<AccountMenu
						side="top"
						align="start"
						label="Account menu"
						class="dark:bg-base-925 z-60 w-56"
						data-slot="account-menu"
					>
						{#snippet trigger({ props })}
							<Button
								{...props}
								variant="ghost"
								aria-label="Account menu"
								data-account-menu-trigger
								class={expanded ? 'w-full justify-start gap-3 px-2' : 'size-11 p-1.5'}
							>
								<Avatar {name} src={user.profile?.avatar} size={30} aria-hidden="true" />
								{#if expanded}<span class="min-w-0 text-left"
										><span class="block truncate text-sm">{name}</span
										>{#if user.profile?.handle}<span
												class="text-base-600 dark:text-base-400 block truncate text-xs"
												>@{user.profile.handle}</span
											>{/if}</span
									>{/if}
							</Button>
						{/snippet}
						<MenuItem
							icon={UserRound}
							href={resolve('/(app)/p/[actor]', { actor: user.profile?.handle || user.did || '' })}
							onselect={close}>Go to profile</MenuItem
						>
						<MenuItem icon={QrCode} href={resolve('/(app)/tools/meet')} onselect={close}
							>Meet</MenuItem
						>
						<MenuItem
							icon={LogOut}
							onselect={() => {
								close();
								void signOut();
							}}>Sign out</MenuItem
						>
					</AccountMenu>
				{:else}
					<Button
						variant="ghost"
						title="Log in"
						onclick={() => {
							close();
							atProtoLoginModalState.show();
						}}
						class={expanded ? 'min-h-11 w-full justify-start gap-3 px-3 text-sm' : 'size-11 p-0'}
					>
						<Icon img={LogIn} size={22} />
						<span class={expanded ? '' : 'sr-only'}>Log in</span>
					</Button>
				{/if}
			</div>
		{/snippet}
	</IconRail>
{/if}

<div class={viewport ? 'event-viewport' : 'flex min-h-dvh flex-col sm:ml-18'}>
	{#if !viewport}
		<header
			class={hideBrand
				? 'mx-auto flex w-full max-w-3xl items-center px-6 pt-3 sm:hidden'
				: path === '/' || path === '/my-events'
					? 'mx-auto flex w-full max-w-[108rem] items-center justify-between px-5 pt-5 pb-1 sm:px-8 lg:px-12'
					: 'mx-auto flex w-full max-w-3xl items-center justify-between px-6 pt-7 pb-1'}
		>
			<div class="flex items-center gap-3">
				<IconButton
					label="Open navigation"
					aria-expanded={navigationOpen}
					aria-controls="event-navigation"
					onclick={() => (navigationOpen = true)}
					class="sm:hidden"><Icon img={Menu} size={24} /></IconButton
				>
				{#if !hideBrand}
					<a
						href={resolve('/(app)')}
						aria-label="atmo.rsvp home"
						class="text-base-950 dark:text-base-50 focus-visible:outline-accent-700 dark:focus-visible:outline-accent-300 inline-flex items-center gap-2 outline-offset-4 focus-visible:outline-2"
					>
						<Icon img={CalendarDays} size={26} />
						<span class="text-2xl leading-none font-semibold tracking-tight"
							>atmo<span class="text-base-600 dark:text-base-400">.rsvp</span></span
						>
					</a>
				{/if}
			</div>
			{#if (path === '/' || path === '/my-events') && user.isLoggedIn}
				<Button href={resolve('/(app)/create')} class="max-[375px]:size-10 max-[375px]:p-0"
					><Icon img={Plus} size={17} /><span class="max-[375px]:sr-only">Create event</span
					></Button
				>
			{/if}
		</header>
	{/if}
	<main id="app-main" tabindex="-1" class="flex-1 outline-none">{@render children()}</main>
	{#if !viewport}<AppFooter subject={page.data.reportSubject} />{/if}
</div>
{#if !viewport}
	<LoginModal />
{/if}
{#if notice}
	<div
		class="border-base-300 bg-base-50 dark:bg-base-925 fixed bottom-4 left-1/2 z-40 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-xl border px-4 py-2 text-sm shadow-sm dark:border-[color-mix(in_srgb,var(--base-800)_80%,var(--base-950))]"
	>
		<p role={notice.alert ? 'alert' : 'status'}>{notice.text}</p>
		{#if viewport}
			<IconButton label="Dismiss" onclick={() => (notice = null)}>
				<Icon img={X} size={18} />
			</IconButton>
		{/if}
	</div>
{/if}

<!-- The only owner of description/social tags; routes return pageDescription, ogImage and ogTitle. -->
<svelte:head>
	{#if !page.data.noPreview}
		<meta name="description" content={description} />
		<meta property="og:title" content={page.data.ogTitle ?? page.data.pageTitle ?? 'atmo.rsvp'} />
		<meta property="og:description" content={description} />
		<meta property="og:image" content={ogImage} />
		<meta property="og:site_name" content="atmo.rsvp" />
		<meta name="twitter:card" content="summary_large_image" />
		<meta name="twitter:image" content={ogImage} />
	{/if}
</svelte:head>

<style>
	/* Even the global reduced-motion duration holds the old route's size for a frame. */
	header {
		transition-property: none;
	}
	:global(html):has(.event-viewport),
	:global(body):has(.event-viewport) {
		overflow: clip;
		overscroll-behavior: none;
	}
	.event-viewport {
		position: fixed;
		inset: 0;
		height: 100dvh;
	}
</style>
