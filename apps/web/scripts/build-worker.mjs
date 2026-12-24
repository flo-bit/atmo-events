import { access, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const marker = '// atmo: SvelteKit Worker with scheduled cron forwarding';
const entrypoint = `${marker}
import app from './sveltekit-worker.js';

export default {
	...app,
	scheduled(_event, env, ctx) {
		const request = new Request('http://localhost/api/cron', {
			method: 'POST',
			// SvelteKit 3 also CSRF-checks POSTs with no content type. This is a
			// secret-authenticated server request, not a browser form submission.
			headers: {
				'X-Cron-Secret': env.CRON_SECRET || '',
				'Content-Type': 'application/json'
			}
		});
		ctx.waitUntil(app.fetch(request, env, ctx).then((response) => {
			if (!response.ok) throw new Error('Scheduled cron failed: HTTP ' + response.status);
			return response;
		}));
	}
};
`;

/** Wrap the adapter's public default export, without depending on bundler variable names. */
export async function buildWorker(file = resolve('.svelte-kit/worker.js')) {
	const app = join(dirname(file), 'sveltekit-worker.js');
	const source = await readFile(file, 'utf8');
	if (source.startsWith(marker)) {
		await access(app);
		return;
	}
	await rename(file, app);
	await writeFile(file, entrypoint);
}

// Different Worker binding objects can still point at the same D1 database.
// Check the identifiers while Wrangler's configuration is available.
export function checkProjectionDatabases(databases) {
	for (const projection of databases) {
		if (!['GROUPS_DB', 'SPACES_DB'].includes(projection.binding)) continue;
		for (const other of databases) {
			if (other === projection) continue;
			for (const id of [projection.database_id, projection.preview_database_id]) {
				if (id && (id === other.database_id || id === other.preview_database_id)) {
					throw new Error(`${projection.binding} must not share D1 storage with ${other.binding}`);
				}
			}
		}
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	const { unstable_readConfig } = await import('wrangler');
	checkProjectionDatabases(unstable_readConfig({ env: process.env.CLOUDFLARE_ENV }).d1_databases);
	await buildWorker();
	console.log('Worker entrypoint: SvelteKit fetch + scheduled() → /api/cron');
}
