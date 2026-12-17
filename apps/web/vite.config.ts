import adapter from '@sveltejs/adapter-cloudflare';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import tailwindcss from '@tailwindcss/vite';
import { sveltekit } from '@sveltejs/kit/vite';
import { configDefaults, defineConfig } from 'vitest/config';
import { loadEnv, searchForWorkspaceRoot } from 'vite';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { DEV_PORT } from './src/lib/atproto/settings.ts';
import { unwasm } from 'unwasm/plugin';

const kitRoot = dirname(dirname(createRequire(import.meta.url).resolve('@atmo-dev/kit/theme.css')));
const floBit = 'did:plc:257wekqxg4hyapkq6k47igmp';
const webRoot = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig(({ command, mode }) => {
	const { OAUTH_PUBLIC_URL, LOCAL_STATE_DIR } = loadEnv(mode, process.cwd(), [
		'OAUTH_PUBLIC_URL',
		'LOCAL_STATE_DIR'
	]);
	// Keep the flo-bit.dev rollout in both production bundles. Explicit build
	// settings, including an empty creator list for rollback, take precedence.
	const tiles =
		command === 'build' && mode === 'production'
			? loadEnv(mode, webRoot, ['VITE_EVENT_', 'VITE_PRIVATE_EVENT_TILES', 'VITE_GUEST_RESPONSES'])
			: null;
	return {
		define: tiles
			? {
					'import.meta.env.VITE_EVENT_TILES': JSON.stringify(tiles.VITE_EVENT_TILES ?? '1'),
					'import.meta.env.VITE_EVENT_TILE_CREATORS': JSON.stringify(
						tiles.VITE_EVENT_TILE_CREATORS ?? floBit
					),
					// Widening public authoring must never widen the private pilot.
					'import.meta.env.VITE_PRIVATE_INVITATION_HOST': JSON.stringify(floBit),
					'import.meta.env.VITE_PRIVATE_EVENT_TILES': JSON.stringify(
						tiles.VITE_PRIVATE_EVENT_TILES ?? '1'
					),
					'import.meta.env.VITE_GUEST_RESPONSES': JSON.stringify(tiles.VITE_GUEST_RESPONSES ?? '1')
				}
			: {},
		plugins: [
			sveltekit({
				preprocess: vitePreprocess(),
				// LOCAL_STATE_DIR, relative to apps/web, keeps the dev server's local D1, KV and R2
				// somewhere other than .wrangler/state; wrangler's --local --persist-to <it> reads them.
				// snowglobe.yml sets it, because contrail ties a database to the first Jetstream it
				// reads, so another atproto network needs a database of its own.
				adapter: adapter(
					LOCAL_STATE_DIR
						? { platformProxy: { persist: { path: resolve(webRoot, LOCAL_STATE_DIR, 'v3') } } }
						: {}
				),
				experimental: { remoteFunctions: true }
			}),
			tailwindcss()
		],
		// Both entries share the same runtime network settings during development.
		// The kit's root stays out of pre-bundling with its events entry, so the embed settings a private
		// event's page makes with setLinkEmbeds are the ones its EventView reads, in dev as in a build.
		optimizeDeps: {
			exclude: ['@atmo-dev/kit', '@atmo-dev/kit/events', '@atmo-dev/kit/events-data']
		},
		resolve: {
			alias: {
				...(process.env.VITEST
					? {
							'cloudflare:workers': fileURLToPath(
								new URL('./src/test/cloudflare.ts', import.meta.url)
							)
						}
					: {})
			},
			dedupe: ['svelte', 'bits-ui', '@internationalized/date']
		},
		test: {
			setupFiles: ['./src/test/setup.ts'],
			env: { VITE_PRIVATE_INVITATION_HOST: 'did:plc:hosthosthosthosthosthost' },
			exclude: [...configDefaults.exclude, '**/*.browser.spec.ts']
		},
		// Transform the country helper's JSON datasets during SSR (including Vitest).
		// The helper intentionally does not import this package's CommonJS runtime.
		ssr: { noExternal: ['i18n-iso-countries'] },
		build: {
			rollupOptions: {
				// Emits `*.wasm?module` imports (Takumi's OG renderer) as Worker WASM modules.
				plugins: [unwasm({ esmImport: true, lazy: true })]
			}
		},
		server: {
			// Local kit builds and font assets may live outside this workspace.
			fs: { allow: [searchForWorkspaceRoot(process.cwd()), kitRoot] },
			host: '127.0.0.1',
			port: DEV_PORT,
			allowedHosts: OAUTH_PUBLIC_URL ? [new URL(OAUTH_PUBLIC_URL).hostname] : []
		}
	};
});
