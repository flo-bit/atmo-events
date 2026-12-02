// Starts atmo's dev server on the local network for the e2e run, and stops it afterwards.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { existsSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestProject } from 'vitest/node';
import { ATMO, ATMO_STATE_DIR } from './network';

declare module 'vitest' {
	export interface ProvidedContext {
		cronSecret: string;
		/** POST here restarts atmo's dev server, keeping its database and secrets. */
		restartUrl: string;
	}
}

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const webRoot = join(repoRoot, 'apps/web');

async function answers(url: string) {
	try {
		// Bounded, so a server that takes the connection and never answers can't outlast the deadline.
		return (await fetch(url, { signal: AbortSignal.timeout(5000) })).status < 500;
	} catch {
		return false;
	}
}

/** Whether anything accepts connections on atmo's port, answering or not. */
function listening() {
	const { hostname, port } = new URL(ATMO);
	return new Promise<boolean>((resolve) => {
		const socket = connect({ host: hostname, port: Number(port) });
		const done = (open: boolean) => {
			socket.destroy();
			resolve(open);
		};
		socket.setTimeout(2000, () => done(true));
		socket.once('connect', () => done(true));
		socket.once('error', () => done(false));
	});
}

export default async function setup(project: TestProject) {
	try {
		return await start(project);
	} catch (error) {
		// Vitest prints an error thrown here as "No test files found" and a crash of its own, so
		// say what went wrong first.
		console.error(`\natmo's e2e setup: ${error instanceof Error ? error.message : error}\n`);
		throw error;
	}
}

async function start(project: TestProject) {
	// The sign-in returns to this exact address, so the port has to be ours.
	if (await answers(ATMO)) {
		throw new Error(`Something already answers at ${ATMO}. Stop it and run the tests again.`);
	}
	// With a .dev.vars, wrangler reads only that file, so the settings below would not reach atmo.
	if (existsSync(join(webRoot, '.dev.vars'))) {
		throw new Error('apps/web/.dev.vars hides these tests’ settings from atmo. Move it aside.');
	}

	// A fresh database each run, so nothing an earlier network left in it carries over: a
	// restarted Jetstream counts from 1 again, and atmo would wait past where it stopped before.
	const state = resolve(webRoot, ATMO_STATE_DIR);
	const inWrangler = relative(join(webRoot, '.wrangler'), state);
	if (!inWrangler || inWrangler.startsWith('..') || isAbsolute(inWrangler)) {
		throw new Error('E2E_ATMO_STATE_DIR must be a folder inside apps/web/.wrangler.');
	}
	rmSync(state, { recursive: true, force: true });

	const cronSecret = randomBytes(16).toString('hex');
	// atmo gets the network's settings from `snowglobe run --app atmo`, and none of the test
	// accounts' passwords. Nor Vitest's own variables (VITEST*, NODE_ENV=test): with them, the
	// dev server stopped during startup.
	const env = {
		...Object.fromEntries(
			Object.entries(process.env).filter(
				([name]) => !name.startsWith('E2E_') && !name.startsWith('VITEST') && name !== 'NODE_ENV'
			)
		),
		CRON_SECRET: cronSecret,
		// The same for every start in this run: sign-in cookies are signed with it.
		COOKIE_SECRET: process.env.COOKIE_SECRET ?? randomBytes(32).toString('hex')
	};

	let server = await startAtmo(env);
	// For the test that restarts atmo: a session must outlive the process that stored it.
	const restartToken = randomBytes(16).toString('hex');
	const control = createServer((request, response) => {
		if (request.method !== 'POST' || request.url !== `/restart/${restartToken}`) {
			response.writeHead(404).end();
			return;
		}
		(async () => {
			await server.stop();
			server = await startAtmo(env);
		})().then(
			() => response.writeHead(204).end(),
			(error) => response.writeHead(500).end(error instanceof Error ? error.message : 'failed')
		);
	});
	await new Promise<void>((done) => control.listen(0, '127.0.0.1', done));
	const { port } = control.address() as AddressInfo;

	project.provide('cronSecret', cronSecret);
	project.provide('restartUrl', `http://127.0.0.1:${port}/restart/${restartToken}`);
	return async () => {
		control.close();
		await server.stop();
	};
}

/** atmo's dev server, once it answers. `stop` resolves when it is gone and the port is free. */
async function startAtmo(env: Record<string, string | undefined>) {
	const server = spawn(
		'pnpm',
		[
			'exec',
			'snowglobe',
			'run',
			'--app',
			'atmo',
			'--',
			'pnpm',
			'--filter',
			'web',
			'dev',
			// Fail rather than move to another port: the sign-in returns to this one.
			'--strictPort'
		],
		{ cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }
	);
	let log = '';
	server.stdout?.on('data', (chunk) => (log += chunk));
	server.stderr?.on('data', (chunk) => (log += chunk));
	// exitCode stays null when a signal ends the server, so check both.
	const ended = () => server.exitCode !== null || server.signalCode !== null;
	const signal = (name: NodeJS.Signals) => {
		try {
			if (server.pid) process.kill(-server.pid, name);
		} catch {
			// already gone
		}
	};
	const gone = async () => ended() && !(await listening());
	const waitUntilGone = async (ms: number) => {
		const deadline = Date.now() + ms;
		while (!(await gone())) {
			if (Date.now() > deadline) return false;
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		return true;
	};
	const stop = async () => {
		signal('SIGTERM');
		if (await waitUntilGone(20_000)) return;
		signal('SIGKILL');
		// The next start needs this port (--strictPort), so do not return while it is taken.
		if (!(await waitUntilGone(10_000))) {
			throw new Error(`atmo's dev server did not stop: something still listens at ${ATMO}.`);
		}
	};

	const deadline = Date.now() + 120_000;
	while (!(await answers(ATMO))) {
		if (ended() || Date.now() > deadline) {
			signal('SIGTERM');
			throw new Error(`atmo's dev server did not start at ${ATMO}:\n${log.slice(-3000)}`);
		}
		await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	return { stop };
}
