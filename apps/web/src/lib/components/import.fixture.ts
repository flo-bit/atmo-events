// Browser-test helpers for importing an event into /create, with the import service stubbed.
import { vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { EventImportPrefill } from '#lib/import-event.js';

/** A small but real PNG, so an imported cover can be decoded. */
export const COVER =
	'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

export function imported(more: Partial<EventImportPrefill> = {}): EventImportPrefill {
	return {
		source: 'https://lu.ma/dinner',
		name: 'Dinner',
		startsAt: '2099-01-01T18:00:00.000Z',
		endsAt: '2099-01-01T20:00:00.000Z',
		timezone: 'UTC',
		...more
	};
}

type Answer = { status?: number; body: unknown } | Error;

/** Stubs the import service. Each call answers with the next queued answer; a deferred one waits
 *  until it is let go, for a test to act while a request is under way. */
export function stubImportService() {
	const queue: Array<() => Promise<Answer>> = [];
	const requests: Array<{ url: string; signal?: AbortSignal | null }> = [];
	const real = globalThis.fetch;
	const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
		const target =
			typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
		if (!target.endsWith('/api/import-event')) return real(input, init);
		requests.push({ url: JSON.parse(String(init?.body)).url, signal: init?.signal });
		const next = queue.shift();
		if (!next) throw new Error('No import answer queued');
		const answer = await next();
		if (answer instanceof Error) throw answer;
		return new Response(JSON.stringify(answer.body), {
			status: answer.status ?? 200,
			headers: { 'content-type': 'application/json' }
		});
	});
	return {
		requests,
		answer(body: unknown, status = 200) {
			queue.push(async () => ({ body, status }));
		},
		fail(error = new TypeError('offline')) {
			queue.push(async () => error);
		},
		/** An answer held until `release` is called. */
		defer(body: unknown, status = 200) {
			let release!: () => void;
			const held = new Promise<void>((done) => (release = done));
			queue.push(async () => {
				await held;
				return { body, status };
			});
			return release;
		},
		restore: () => spy.mockRestore()
	};
}

export const importButton = () => page.getByRole('button', { name: 'Import event', exact: true });
export const importDialog = () => page.getByRole('dialog', { name: 'Import event' });
export const linkInput = () => importDialog().getByRole('textbox', { name: 'Event link' });
export const submitImport = () =>
	importDialog().getByRole('button', { name: /^(Import event|Replace event details)$/ });

/** Opens the dialog from the page's own button and asks for a link. */
export async function importFrom(link = 'https://lu.ma/dinner') {
	await importButton().click();
	await linkInput().fill(link);
	await submitImport().click();
}

/** Opens the dialog and types a link without asking yet. */
export async function openWithLink(link = 'https://lu.ma/dinner') {
	await importButton().click();
	await linkInput().click();
	await userEvent.keyboard(link);
}
