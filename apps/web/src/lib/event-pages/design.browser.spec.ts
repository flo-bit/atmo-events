import { beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { staticPreview } from './preview';
import InvitationDesign from './InvitationDesign.svelte';
import '../../app.css';

const mocks = vi.hoisted(() => ({
	ownPages: vi.fn(),
	uploadPage: vi.fn(),
	saveDesign: vi.fn(),
	notify: vi.fn(),
	runtime: vi.fn(),
	bridge: vi.fn()
}));
vi.mock('./pages.remote', () => mocks);
vi.mock('../contrail', () => ({ notifyContrailOfUpdate: mocks.notify }));
vi.mock('./player', () => ({ publicHost: mocks.runtime, bridge: mocks.bridge }));
vi.mock('../components/LoginModal.svelte', () => ({ default: vi.fn() }));
const did = 'did:plc:hosthosthosthosthosthost';
const pin = {
	uri: `at://${did}/ing.dasl.masl/page`,
	cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
};
const data = {
	did,
	rkey: 'event',
	cid: 'old',
	name: 'Private dinner',
	privateEvent: true,
	pin: null
};
const button = (name: string) => page.getByRole('button', { name, exact: true });
beforeEach(() => {
	vi.resetAllMocks();
	mocks.ownPages.mockResolvedValue({ choices: [{ name: 'Orchard', ...pin }], allowed: true });
	mocks.saveDesign.mockResolvedValue('new');
	mocks.runtime.mockResolvedValue({
		Player: (_anchor: unknown, props: { atproto: unknown }) => {
			void props.atproto;
		},
		host: { stopAll: vi.fn() }
	});
});

it('previews only on demand with sample data, then saves and removes explicitly', async () => {
	await render(InvitationDesign, data);
	await expect.element(button('Orchard')).toBeVisible();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	expect(mocks.runtime).not.toHaveBeenCalled();
	await button('Preview').click();
	await expect.poll(() => mocks.bridge).toHaveBeenCalled();
	expect(mocks.bridge.mock.calls[0][0].value.name).toBe('Garden party');
	expect(JSON.stringify(mocks.bridge.mock.calls)).not.toContain(data.name);
	await button('Close preview').click();
	expect(button('Save design').query()).toBeNull();
	await button('Orchard').click();
	await button('Save design').click();
	expect(mocks.saveDesign).toHaveBeenCalledWith({
		did,
		rkey: 'event',
		cid: 'old',
		privateEvent: true,
		pin
	});
	await button('Remove').click();
	expect(mocks.saveDesign).toHaveBeenCalledTimes(1);
	await button('Save removal').click();
	expect(mocks.saveDesign).toHaveBeenLastCalledWith({
		did,
		rkey: 'event',
		cid: 'new',
		privateEvent: true,
		pin: null
	});
	expect(mocks.notify).not.toHaveBeenCalled();
});

it('falls back to a compact Preview row if the artwork fails', async () => {
	mocks.ownPages.mockResolvedValue({
		choices: [{ name: 'Orchard', ...pin, artwork: 'data:image/png;base64,AAAA' }],
		allowed: true
	});
	await render(InvitationDesign, data);
	await expect.element(button('Preview')).toBeVisible();
	expect(button('Orchard').element().querySelector('img')).toBeNull();
	expect(mocks.runtime).not.toHaveBeenCalled();
});

it('shows a static proof and public warning without sending event data or publishing on selection', async () => {
	mocks.ownPages.mockResolvedValue({ choices: [], allowed: true });
	mocks.uploadPage.mockResolvedValue({ ...pin, name: 'Garden' });
	await render(InvitationDesign, data);
	await expect.element(page.getByText('No templates yet.', { exact: false })).toBeVisible();
	const input = document.querySelector<HTMLInputElement>('input[type=file]')!;
	const file = new File(['<h1>Welcome</h1>'], 'index.html');
	Object.defineProperty(file, 'webkitRelativePath', { value: 'Garden/index.html' });
	Object.defineProperty(input, 'files', { value: [file] });
	input.dispatchEvent(new Event('change', { bubbles: true }));
	await expect.element(page.getByText('All files will be public')).toBeVisible();
	const frame = document.querySelector('iframe')!;
	expect(frame.srcdoc).toContain('Welcome');
	expect(frame.getAttribute('sandbox')).toBe('');
	expect(mocks.uploadPage).not.toHaveBeenCalled();
	await button('Publish template').click();
	expect(Object.keys(mocks.uploadPage.mock.calls[0][0]).sort()).toEqual([
		'did',
		'files',
		'name',
		'scopes'
	]);
	await expect.element(button('Save design')).toBeVisible();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
});

it('copies static layout but not navigation, scripts or external image sources', () => {
	const html =
		'<meta http-equiv="refresh" content="0"><script>run()</script><a href="/test">Hello</a><img src="https://example.invalid/a" onerror="run()">';
	const result = staticPreview({
		name: 'Garden',
		scopes: [],
		files: [{ path: 'index.html', bytes: new TextEncoder().encode(html) }]
	});
	expect(result).toContain('Hello');
	expect(result).not.toMatch(/refresh|run\(|href=|example.invalid/);
});
