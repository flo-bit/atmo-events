import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import type { EventEditorPrefill } from '@atmo-dev/kit/events';
import type { ImportState, ImportTarget } from '#lib/import-event-prefill.js';
import {
	COVER,
	importDialog,
	imported,
	linkInput,
	stubImportService,
	submitImport
} from './import.fixture.js';
import '../../app.css';
import ImportEventModal from './ImportEventModal.svelte';

/** An editor as the dialog sees it: only its two import methods, which keep Kit's contract.
 *  `calls` lists the imports it applied; `applies: false` makes it refuse any import. */
function fakeEditor(state: ImportState = 'empty', applies = true) {
	const editor = {
		state,
		applies,
		calls: [] as Array<{ prefill: EventEditorPrefill; allowReplace: boolean }>,
		getImportState: () => editor.state,
		refused: [] as boolean[],
		importEvent(prefill: EventEditorPrefill, allowReplace: boolean) {
			const allowed =
				editor.applies && editor.state !== 'blocked' && (editor.state === 'empty' || allowReplace);
			if (!allowed) {
				editor.refused.push(allowReplace);
				return false;
			}
			editor.calls.push({ prefill, allowReplace });
			return true;
		}
	};
	return editor;
}

const ALICE = 'did:plc:alice';
const NOT_NOW =
	'Your event can’t be replaced right now. What you wrote is kept. Close this, check your event, then try again.';
const BOB = 'did:plc:bob';

let service: ReturnType<typeof stubImportService>;
beforeEach(() => {
	document.body.classList.add('atmo', 'zinc', 'rose');
	service = stubImportService();
});
afterEach(() => {
	service.restore();
	document.body.innerHTML = '';
});

async function open(editor: ImportTarget | undefined, account: string | undefined = ALICE) {
	return await render(ImportEventModal, { props: { open: true, target: () => editor, account } });
}

async function ask(link = 'https://lu.ma/dinner') {
	await linkInput().fill(link);
	await submitImport().click();
}

const closed = () => expect.element(importDialog()).not.toBeInTheDocument();

describe('importing into an untouched event', () => {
	it('focuses the link, says nothing of replacing, and fills the event in', async () => {
		const editor = fakeEditor('empty');
		await open(editor);
		await expect.element(linkInput()).toHaveFocus();
		await expect.element(submitImport()).toHaveTextContent('Import event');
		expect(
			importDialog()
				.getByText(/replaces what you/)
				.elements()
		).toHaveLength(0);

		service.answer(
			imported({
				links: [{ uri: 'https://lu.ma/dinner/', name: 'Tickets' }],
				imageDataUrl: COVER
			})
		);
		await importDialog().getByRole('checkbox').click();
		await ask();
		await closed();
		expect(service.requests.map((r) => r.url)).toEqual(['https://lu.ma/dinner']);
		expect(editor.calls).toHaveLength(1);
		const { prefill, allowReplace } = editor.calls[0];
		expect(allowReplace).toBe(false);
		expect(prefill.name).toBe('Dinner');
		expect(prefill.links).toEqual([{ uri: 'https://lu.ma/dinner/', name: 'Original event' }]);
		expect(prefill.additionalData).toEqual({
			externalSource: { url: 'https://lu.ma/dinner', rsvpMode: 'external_only' }
		});
		expect(prefill.thumbnailFile).toBeInstanceOf(File);
		expect(prefill.thumbnailFile?.type).toBe('image/png');
	});
});

describe('importing over what the host wrote', () => {
	it('warns first, and replaces only through the explicit button', async () => {
		const editor = fakeEditor('replace');
		await open(editor);
		await expect
			.element(importDialog().getByText('This replaces what you’ve written so far.'))
			.toBeVisible();
		await expect.element(submitImport()).toHaveTextContent('Replace event details');
		service.answer(imported());
		await ask();
		await closed();
		expect(editor.calls.map((c) => c.allowReplace)).toEqual([true]);
	});

	it('does not replace work written after the dialog opened without warning', async () => {
		const editor = fakeEditor('empty');
		await open(editor);
		await expect.element(submitImport()).toHaveTextContent('Import event');
		editor.state = 'replace';
		service.answer(imported());
		await ask();
		await expect
			.element(importDialog().getByRole('alert'))
			.toHaveTextContent('Your event has changed. Import again to replace it.');
		expect(editor.calls).toEqual([]);
		await expect.element(submitImport()).toHaveTextContent('Replace event details');

		service.answer(imported());
		await submitImport().click();
		await closed();
		expect(editor.calls.map((c) => c.allowReplace)).toEqual([true]);
	});

	it('says so when the editor can’t take it now, and changes nothing', async () => {
		const editor = fakeEditor('blocked', false);
		await open(editor);
		service.answer(imported());
		await ask();
		await expect.element(importDialog().getByRole('alert')).toHaveTextContent(NOT_NOW);
		expect(editor.calls).toEqual([]);
	});

	it('says what to do, without a reload, when a replacement is refused (e.g. a newer draft in another tab)', async () => {
		const editor = fakeEditor('replace', false);
		await open(editor);
		service.answer(imported());
		await ask();
		const alert = importDialog().getByRole('alert');
		await expect.element(alert).toHaveTextContent(NOT_NOW);
		expect(alert.element().textContent).not.toMatch(/reload|refresh/i);
		expect(editor.calls).toEqual([]);
		expect(editor.refused).toEqual([true]);
		// The dialog stays usable, so the host can close it and keep what they wrote.
		await expect.element(submitImport()).toBeEnabled();
	});

	it('stays open with an error when the editor declines it', async () => {
		const editor = fakeEditor('empty', false);
		await open(editor);
		service.answer(imported());
		await ask();
		await expect.element(importDialog().getByRole('alert')).toHaveTextContent(NOT_NOW);
		expect(editor.calls).toEqual([]);
	});
});

describe('when an import fails', () => {
	it('shows the service’s error and keeps the dialog', async () => {
		const editor = fakeEditor();
		await open(editor);
		service.answer({ error: 'That page has no event.' }, 422);
		await ask();
		await expect
			.element(importDialog().getByRole('alert'))
			.toHaveTextContent('That page has no event.');
		expect(editor.calls).toEqual([]);
	});

	it('says so when the service can’t be reached', async () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const editor = fakeEditor();
		await open(editor);
		service.fail();
		await ask();
		await expect
			.element(importDialog().getByRole('alert'))
			.toHaveTextContent('Could not reach the import service.');
		expect(editor.calls).toEqual([]);
	});
});

describe('an import that is no longer wanted', () => {
	it('is dropped when the dialog is cancelled', async () => {
		const editor = fakeEditor();
		await open(editor);
		const release = service.defer(imported());
		await ask();
		await importDialog().getByRole('button', { name: 'Cancel' }).click();
		await closed();
		expect(service.requests[0].signal?.aborted).toBe(true);
		release();
		await new Promise((r) => setTimeout(r, 50));
		expect(editor.calls).toEqual([]);
	});

	it('is dropped when cancelled, even once the dialog is open again with a new request', async () => {
		const editor = fakeEditor('replace');
		const screen = await open(editor);
		const releaseFirst = service.defer(imported({ name: 'First' }));
		await ask('https://lu.ma/first');
		await importDialog().getByRole('button', { name: 'Cancel' }).click();
		await closed();

		// Opened again: the host still sees the warning, and asks for another link.
		await screen.rerender({ open: true });
		await expect.element(submitImport()).toHaveTextContent('Replace event details');
		await expect.element(linkInput()).toHaveValue('');
		const releaseSecond = service.defer(imported({ name: 'Second' }));
		await ask('https://lu.ma/second');

		// The first answer arrives late: it neither fills the event in nor ends the second request.
		releaseFirst();
		await new Promise((r) => setTimeout(r, 100));
		expect(editor.calls).toEqual([]);
		await expect.element(importDialog().getByRole('button', { name: 'Importing…' })).toBeVisible();
		expect(importDialog().getByRole('alert').elements()).toHaveLength(0);

		releaseSecond();
		await closed();
		expect(editor.calls.map((c) => [c.prefill.name, c.allowReplace])).toEqual([['Second', true]]);
	});

	it('is dropped when the dialog is closed with Escape', async () => {
		const editor = fakeEditor();
		await open(editor);
		const release = service.defer(imported());
		await ask();
		await userEvent.keyboard('{Escape}');
		await closed();
		release();
		await new Promise((r) => setTimeout(r, 50));
		expect(editor.calls).toEqual([]);
	});

	it('is dropped when the account changes, and the dialog closes', async () => {
		const editor = fakeEditor();
		const screen = await open(editor, ALICE);
		const release = service.defer(imported());
		await ask();
		await screen.rerender({ account: BOB });
		await closed();
		release();
		await new Promise((r) => setTimeout(r, 50));
		expect(editor.calls).toEqual([]);
	});

	it('is dropped when the page is left', async () => {
		const editor = fakeEditor();
		const screen = await open(editor);
		const release = service.defer(imported());
		await ask();
		await screen.unmount();
		expect(service.requests[0].signal?.aborted).toBe(true);
		release();
		await new Promise((r) => setTimeout(r, 50));
		expect(editor.calls).toEqual([]);
	});
});
