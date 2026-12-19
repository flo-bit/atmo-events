import { beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { staticPreview } from './preview';
import { generatedImage, uploadImage } from './preview-image';
import InvitationDesign from './InvitationDesign.svelte';
import '../../app.css';

const mocks = vi.hoisted(() => ({
	requestPermissions: vi.fn(),
	ownPages: vi.fn(),
	presetPages: vi.fn(),
	uploadPage: vi.fn(),
	saveDesign: vi.fn(),
	notify: vi.fn(),
	runtime: vi.fn(),
	bridge: vi.fn()
}));
vi.mock('@svelte-atproto/oauth/client', () => ({ requestPermissions: mocks.requestPermissions }));
vi.mock('./pages.remote', () => mocks);
vi.mock('./creators', () => ({ creatorAllowed: (id: string) => id === did }));
vi.mock('../contrail', () => ({ notifyContrailOfUpdate: mocks.notify }));
vi.mock('./player', () => ({ publicHost: mocks.runtime, bridge: mocks.bridge }));
vi.mock('../components/LoginModal.svelte', () => ({ default: vi.fn() }));
const did = 'did:plc:hosthosthosthosthosthost';
const pin = {
	uri: `at://${did}/ing.dasl.masl/page`,
	cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku'
};
const space = `at:space/${did}/community.lexicon.calendar.collection/event`;
const data = {
	did,
	rkey: 'event',
	cid: 'old',
	details: {
		uri: `${space}/${did}/community.lexicon.calendar.event/event`,
		space,
		value: {
			$type: 'community.lexicon.calendar.event',
			name: 'Private dinner',
			startsAt: '2030-07-12T18:00:00Z'
		}
	},
	privateEvent: true,
	pin: null
};
const button = (name: string) => page.getByRole('button', { name, exact: true });
beforeEach(() => {
	vi.resetAllMocks();
	mocks.presetPages.mockResolvedValue([]);
	mocks.ownPages.mockResolvedValue({ choices: [{ name: 'Orchard', ...pin }], allowed: true });
	mocks.saveDesign.mockResolvedValue('new');
	mocks.runtime.mockResolvedValue({
		Player: (_anchor: unknown, props: { atproto: unknown }) => {
			mocks.bridge(props.atproto);
		},
		host: { stopAll: vi.fn() }
	});
});

it('gates only folder uploads and requests publishing access before file selection', async () => {
	const pending = Promise.withResolvers<{ choices: unknown[]; allowed: boolean }>();
	mocks.ownPages.mockReturnValue(pending.promise);
	await render(InvitationDesign, data);
	const grant = button('Allow publishing');
	expect(grant.query()).toBeNull();
	expect(document.querySelector('input[webkitdirectory]')).toBeNull();
	pending.resolve({ choices: [{ name: 'Orchard', ...pin }], allowed: false });
	await expect.element(grant).toBeVisible();
	const guide = page.getByRole('link', { name: /How to create a WebTile/ });
	await expect.element(guide).toBeVisible();
	await expect.element(guide).toHaveAttribute('href', '/docs/invitations');
	await expect.element(guide).toHaveAttribute('target', '_blank');
	await expect.element(guide).toHaveAttribute('rel', 'noopener noreferrer');
	await expect.element(button('Orchard')).toBeEnabled();
	expect(page.getByText('Drop a folder', { exact: false }).query()).toBeNull();
	expect(document.querySelector('input[webkitdirectory]')).toBeNull();
	expect(mocks.requestPermissions).not.toHaveBeenCalled();
	mocks.requestPermissions.mockRejectedValueOnce(new Error());
	await grant.click();
	expect(mocks.requestPermissions).toHaveBeenCalledWith(
		['repo:ing.dasl.masl?action=create', 'blob:application/octet-stream'],
		{ returnTo: location.pathname }
	);
	await expect.element(page.getByText('Could not request permission.')).toBeVisible();
	await expect.element(grant).toBeEnabled();
	expect(mocks.uploadPage).not.toHaveBeenCalled();
});

it('previews only after consent with real private details, then saves and removes explicitly', async () => {
	await render(InvitationDesign, data);
	await expect.element(button('Orchard')).toBeVisible();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	expect(mocks.runtime).not.toHaveBeenCalled();
	await button('Preview').click();
	await expect.element(button('Preview with private details')).toBeVisible();
	expect(mocks.runtime).not.toHaveBeenCalled();
	await button('Preview with private details').click();
	await expect.poll(() => mocks.bridge).toHaveBeenCalled();
	expect(mocks.bridge.mock.calls[0][0]).toEqual({
		network: 'standard',
		access: 'context',
		trustedEventAuthor: did,
		params: { record: data.details.uri, value: data.details.value, space, cid: 'old' }
	});
	await button('Close preview').click();
	expect(button('Save design').query()).toBeNull();
	await button('Orchard').click();
	expect(button('From template').query()).toBeNull();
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

it('pins a preset directly without uploading, copying or automatically sending private details', async () => {
	const preset = { ...pin, uri: 'at://did:plc:b63bmauox6z5rbibwrhxrdnw/ing.dasl.masl/demo' };
	mocks.presetPages.mockResolvedValue([{ ...preset, name: 'Phase' }]);
	await render(InvitationDesign, data);
	await button('Phase').click();
	expect(mocks.runtime).not.toHaveBeenCalled();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	await button('Save design').click();
	expect(mocks.saveDesign).toHaveBeenCalledWith({
		...{ did, rkey: data.rkey, cid: data.cid, privateEvent: true },
		pin: preset
	});
	expect(mocks.uploadPage).not.toHaveBeenCalled();
});

it('falls back to a compact Preview row if the artwork fails', async () => {
	mocks.ownPages.mockResolvedValue({
		choices: [{ name: 'Orchard', ...pin, artwork: 'data:image/png;base64,AAAA' }],
		allowed: true
	});
	await render(InvitationDesign, data);
	await expect.element(button('Preview')).toBeVisible();
	expect(document.querySelector('img.artwork')).toBeNull();
	expect(mocks.runtime).not.toHaveBeenCalled();
});

async function openFolder() {
	await expect.element(page.getByText('No templates yet.', { exact: false })).toBeVisible();
	const input = document.querySelector<HTMLInputElement>('input[webkitdirectory]')!;
	const file = new File(['<h1>Welcome</h1>'], 'index.html');
	Object.defineProperty(file, 'webkitRelativePath', { value: 'Garden/index.html' });
	Object.defineProperty(input, 'files', { configurable: true, value: [file] });
	input.dispatchEvent(new Event('change', { bubbles: true }));
	await expect.element(page.getByText('All files will be public')).toBeVisible();
}

it('shows a static proof and public warning without sending event data or publishing on selection', async () => {
	mocks.ownPages.mockResolvedValue({ choices: [], allowed: true });
	mocks.uploadPage.mockResolvedValue({ ...pin, name: 'Garden' });
	await render(InvitationDesign, data);
	await openFolder();
	expect(mocks.runtime).not.toHaveBeenCalled();
	const frame = document.querySelector('iframe')!;
	expect(frame.srcdoc).toContain('Welcome');
	expect(frame.getAttribute('sandbox')).toBe('');
	expect(mocks.uploadPage).not.toHaveBeenCalled();
	await button('Publish template').click();
	expect(Object.keys(mocks.uploadPage.mock.calls[0][0]).sort()).toEqual([
		'categories',
		'did',
		'files',
		'name',
		'scopes'
	]);
	await expect.element(button('Save design')).toBeVisible();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
});

const publicData = {
	...data,
	privateEvent: false,
	details: {
		uri: `at://${did}/community.lexicon.calendar.event/event`,
		value: { ...data.details.value, name: 'Public dinner' }
	}
};
const official = Array.from({ length: 8 }, (_, i) => ({
	name: `Preset ${i}`,
	uri: `at://did:plc:b63bmauox6z5rbibwrhxrdnw/ing.dasl.masl/demo${i}`,
	cid: pin.cid,
	artwork: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="640" height="320"/>'
}));

it('reserves the gallery and never starts a saved pin on discovery, hover or scroll', async () => {
	const presets = Promise.withResolvers<typeof official>();
	mocks.presetPages.mockReturnValue(presets.promise);
	const { uri, cid } = official[0];
	await render(InvitationDesign, { ...publicData, pin: { uri, cid } });
	await expect.element(button('Orchard')).toBeInTheDocument();
	const position = () => button('Orchard').element().getBoundingClientRect().top + scrollY;
	const before = position();
	presets.resolve([...official].reverse());
	await expect.element(button('Preset 0')).toBeInTheDocument();
	const cards = [...document.querySelectorAll('.template-strip .template')];
	expect(cards.map((card) => card.textContent?.trim())).toEqual(official.map((item) => item.name));
	expect(new Set(cards.map((card) => card.getBoundingClientRect().top)).size).toBe(1);
	expect(position()).toBe(before);
	await button('Preset 0').hover();
	button('Preset 7').element().scrollIntoView();
	await new Promise((resolve) => setTimeout(resolve, 200));
	expect(document.querySelectorAll('img.artwork')).toHaveLength(8);
	expect(mocks.runtime).not.toHaveBeenCalled();
	await button('Preset 0').click();
	await expect.poll(() => mocks.bridge).toHaveBeenCalledTimes(1);
	expect(mocks.saveDesign).not.toHaveBeenCalled();
});

it('keeps a public template without artwork compact until explicit Preview', async () => {
	await render(InvitationDesign, publicData);
	await button('Orchard').click();
	expect(document.querySelector('img.artwork')).toBeNull();
	expect(mocks.runtime).not.toHaveBeenCalled();
	await button('Preview').click();
	await expect.poll(() => mocks.bridge).toHaveBeenCalledTimes(1);
	expect(document.querySelector('.small')).toBeNull();
});

it('covers the active player until paint, switches immediately and retries failed cards', async () => {
	const own = Promise.withResolvers<{ choices: unknown[]; allowed: boolean }>();
	mocks.ownPages.mockReturnValue(own.promise);
	mocks.presetPages.mockResolvedValue(official.slice(0, 2));
	const mounts: { onready: () => void; onerror: () => void; atproto: unknown }[] = [];
	mocks.runtime.mockResolvedValue({
		readySignal: true,
		Player: (_: unknown, props: (typeof mounts)[number]) => {
			mounts.push(props);
		},
		host: { stopAll: vi.fn() }
	});
	await render(InvitationDesign, publicData);
	const card = button('Preset 0');
	await expect.element(card).toBeEnabled();
	const height = card.element().getBoundingClientRect().height;
	const [first, second] = document.querySelectorAll<HTMLImageElement>('img.artwork');
	const opacity = (img: HTMLImageElement) => getComputedStyle(img).opacity;
	await card.click();
	await expect.poll(() => mounts.length).toBe(1);
	expect(opacity(first)).toBe('1');
	expect(document.querySelector('.small.ready')).toBeNull();
	expect(card.element().getAttribute('aria-busy')).toBe('true');
	expect(mounts[0].atproto).toEqual({
		network: 'standard',
		access: 'context',
		params: { record: publicData.details.uri, value: publicData.details.value, cid: 'old' }
	});
	own.resolve({ choices: [], allowed: true });
	mounts[0].onready();
	await new Promise(requestAnimationFrame);
	expect(opacity(first)).toBe('1');
	await expect.poll(() => opacity(first)).toBe('0');
	expect(card.element().getAttribute('aria-busy')).toBe('false');
	await button('Preset 1').click();
	expect(opacity(first)).toBe('1');
	expect(opacity(second)).toBe('1');
	await expect.poll(() => mounts.length).toBe(2);
	expect(document.querySelectorAll('.small')).toHaveLength(1);
	mounts[0].onerror();
	mounts[1].onready();
	mounts[1].onerror();
	await expect.element(page.getByText('Live preview unavailable.', { exact: false })).toBeVisible();
	expect(document.querySelector('.small')).toBeNull();
	await button('Preset 1').click();
	await expect.poll(() => mounts.length).toBe(3);
	mounts[1].onready();
	await new Promise((resolve) => setTimeout(resolve, 250));
	expect(opacity(second)).toBe('1');
	mounts[2].onready();
	await expect.poll(() => opacity(second)).toBe('0');
	mounts[2].onerror();
	await expect.poll(() => opacity(second)).toBe('1');
	expect(first.isConnected && second.isConnected).toBe(true);
	expect(card.element().getBoundingClientRect().height).toBe(height);
	expect(mocks.saveDesign).not.toHaveBeenCalled();
});

it('requires separate consent for private preset artwork even after another preview', async () => {
	mocks.ownPages.mockResolvedValue({ choices: [], allowed: true });
	mocks.presetPages.mockResolvedValue(official.slice(0, 2));
	mocks.runtime.mockResolvedValue({
		trustedPublisher: true,
		Player: (_: unknown, props: { atproto: unknown }) => {
			mocks.bridge(props.atproto);
		},
		host: { stopAll: vi.fn() }
	});
	await render(InvitationDesign, data);
	await button('Preset 0').click();
	expect(document.querySelectorAll('img.artwork')).toHaveLength(2);
	await button('Preview').click();
	expect(mocks.runtime).not.toHaveBeenCalled();
	await button('Preview with private details').click();
	await expect.poll(() => mocks.bridge).toHaveBeenCalledTimes(1);
	expect(mocks.bridge.mock.calls[0][0].trustedTilePublisher).toBe(
		'did:plc:b63bmauox6z5rbibwrhxrdnw'
	);
	await button('Close preview').click();
	await button('Preset 1').click();
	await button('Preview').click();
	await expect.element(button('Preview with private details')).toBeVisible();
	expect(mocks.bridge).toHaveBeenCalledTimes(1);
});

function folderRuntime() {
	const mount = vi.fn().mockResolvedValue(vi.fn());
	mocks.runtime.mockResolvedValue({
		mountTilePreview: mount,
		loadDomain: 'load.plus.localhost:1234',
		Player: vi.fn(),
		host: { stopAll: vi.fn() }
	});
	mocks.ownPages.mockResolvedValue({ choices: [], allowed: true });
	return mount;
}

it('requires fresh private consent per folder and aborts on cancel', async () => {
	const mount = folderRuntime();
	await render(InvitationDesign, data);
	await openFolder();
	expect(mount).not.toHaveBeenCalled();
	await button('Preview with private details').click();
	await expect.poll(() => mount).toHaveBeenCalledTimes(1);
	const [container, options] = mount.mock.calls[0];
	expect(container.closest('[inert]')).not.toBeNull();
	expect(options.atproto).toEqual({
		network: 'standard',
		access: 'context',
		trustedEventAuthor: did,
		params: { record: data.details.uri, value: data.details.value, space, cid: 'old' }
	});
	expect(options.dataRequest).toBeUndefined();
	expect(button('From template').query()).toBeNull();
	await button('Cancel').click();
	expect(options.signal.aborted).toBe(true);
	await openFolder();
	options.onerror(Error());
	await expect.element(button('Preview with private details')).toBeVisible();
	expect(mount).toHaveBeenCalledTimes(1);
	expect(mocks.uploadPage).not.toHaveBeenCalled();
});

it('retries a failed mount without reusing the failed session', async () => {
	const mount = folderRuntime().mockRejectedValueOnce(Error());
	await render(InvitationDesign, publicData);
	await openFolder();
	await button('Retry live preview').click();
	await expect.element(button('From template')).toBeEnabled();
	expect(mount.mock.calls[0][1].signal.aborted).toBe(true);
	mount.mock.calls[0][1].onerror(Error());
	await button('Cancel').click();
	expect(mount.mock.calls[1][1].signal.aborted).toBe(true);
	expect(mocks.uploadPage).not.toHaveBeenCalled();
});

it('falls back to the inert proof with missing Kit support', async () => {
	mocks.ownPages.mockResolvedValue({ choices: [], allowed: true });
	await render(InvitationDesign, publicData);
	await openFolder();
	await expect.element(button('Retry live preview')).toBeVisible();
	expect(document.querySelector('iframe')?.getAttribute('sandbox')).toBe('');
	expect(button('From template').query()).toBeNull();
	expect(mocks.uploadPage).not.toHaveBeenCalled();
});

it('aborts pending folder exports and ignores late replies on reselection', async () => {
	const mount = folderRuntime();
	await render(InvitationDesign, publicData);
	await openFolder();
	await button('From template').click();
	await button('Preview image').click();
	await expect.poll(() => mount).toHaveBeenCalledTimes(2);
	const { signal, dataRequest } = mount.mock.calls[1][1];
	await expect.element(button('Publish template')).toBeDisabled();
	await button('Cancel').click();
	expect(signal.aborted).toBe(true);
	await openFolder();
	dataRequest.onPayload({
		type: 'preview-image',
		requestId: dataRequest.payload.requestId,
		image: await png()
	});
	await expect.element(button('Use default')).toHaveAttribute('aria-pressed', 'true');
	expect(preview.query()).toBeNull();
	expect(mocks.uploadPage).not.toHaveBeenCalled();
});

it('carries reviewed folder pixels only across explicit successful publish and separate save', async () => {
	const mount = folderRuntime();
	mocks.uploadPage.mockRejectedValueOnce(Error()).mockResolvedValue({ ...pin, name: 'Garden' });
	await render(InvitationDesign, publicData);
	await openFolder();
	await button('From template').click();
	const options = mount.mock.calls[0][1];
	expect(options.loadDomain).toBe('load.plus.localhost:1234');
	expect(options.files).toEqual([
		{ url: '/', type: 'text/html', bytes: new TextEncoder().encode('<h1>Welcome</h1>') }
	]);
	expect(options.atproto).toEqual({
		network: 'standard',
		access: 'context',
		params: { record: publicData.details.uri, cid: 'old', value: publicData.details.value }
	});
	expect(options.dataRequest).toBeUndefined();
	await button('Preview image').click();
	await expect.poll(() => mount).toHaveBeenCalledTimes(2);
	const { payload, onPayload } = mount.mock.calls[1][1].dataRequest;
	expect(payload).toEqual({
		type: 'render-preview',
		requestId: expect.any(String),
		width: 1200,
		height: 630
	});
	onPayload({ type: 'preview-image', requestId: payload.requestId, image: await png() });
	await expect.element(preview).toBeVisible();
	const pixels = await (await fetch((preview.element() as HTMLImageElement).src)).arrayBuffer();
	expect(mocks.uploadPage).not.toHaveBeenCalled();
	await button('Publish template').click();
	await expect.element(page.getByText('Could not publish.', { exact: false })).toBeVisible();
	await expect.element(preview).toBeVisible();
	await button('Publish template').click();
	await expect.element(button('Save design')).toBeEnabled();
	expect(options.signal.aborted).toBe(true);
	expect(mocks.uploadPage.mock.calls[1][0]).not.toHaveProperty('linkPreview');
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	await button('Save design').click();
	const input = mocks.saveDesign.mock.calls[0][0];
	expect(input.pin).toEqual(pin);
	expect(input.linkPreview.mode).toBe('generated');
	expect(await input.linkPreview.image.arrayBuffer()).toEqual(pixels);
});

function fakePlayer() {
	const requests: { payload: { requestId: string }; onPayload: (reply: unknown) => void }[] = [];
	mocks.runtime.mockResolvedValue({
		dataRequest: true,
		Player: (
			_anchor: unknown,
			props: { atproto: unknown; dataRequest?: (typeof requests)[number] }
		) => {
			if (props.dataRequest) {
				mocks.bridge(props.atproto);
				requests.push(props.dataRequest);
			}
		},
		host: { stopAll: vi.fn() }
	});
	return requests;
}
const preview = page.getByRole('img', { name: 'Invitation link preview' });
function png(width = 1200) {
	const canvas = new OffscreenCanvas(width, 630);
	canvas.getContext('2d');
	return canvas.convertToBlob();
}

it.each(['generated', 'uploaded', 'default'] as const)(
	'keeps saved %s through discovery and cancel',
	async (mode) => {
		const own = Promise.withResolvers<{ choices: unknown[]; allowed: boolean }>();
		mocks.ownPages.mockReturnValue(own.promise);
		const choice = button(
			mode === 'generated' ? 'From template' : mode === 'uploaded' ? 'Upload image' : 'Use default'
		);
		await render(InvitationDesign, {
			...publicData,
			pin,
			linkPreview: mode === 'default' ? null : { mode, url: official[0].artwork }
		});
		await expect.element(choice).toHaveAttribute('aria-pressed', 'true');
		own.resolve({
			choices: [
				{ ...pin, name: 'Current', supportsPreview: true },
				{ ...pin, name: 'Other', uri: `${pin.uri}2` }
			],
			allowed: true
		});
		await button('Current').click();
		await expect.element(choice).toHaveAttribute('aria-pressed', 'true');
		expect(button('Save design').query()).toBeNull();
		await button('Other').click();
		await expect.element(button('Use default')).toHaveAttribute('aria-pressed', 'true');
		await button('From template').click();
		const input = document.querySelector<HTMLInputElement>('input[accept="image/jpeg,image/png"]')!;
		input.dispatchEvent(new Event('cancel'));
		await expect.element(button('From template')).toHaveAttribute('aria-pressed', 'true');
		await button('Cancel').click();
		await expect.element(choice).toHaveAttribute('aria-pressed', 'true');
		if (mode !== 'default') await expect.element(preview).toBeVisible();
		expect(mocks.saveDesign).not.toHaveBeenCalled();
		expect(mocks.runtime).not.toHaveBeenCalled();
	}
);

it('keeps an explicit default across late presets and resets it only on a new selection', async () => {
	const presets = Promise.withResolvers<typeof official>();
	mocks.presetPages.mockReturnValue(presets.promise);
	mocks.ownPages.mockResolvedValue({
		choices: [{ name: 'Orchard', ...pin, supportsPreview: true }],
		allowed: true
	});
	await render(InvitationDesign, publicData);
	await button('Orchard').click();
	await button('Use default').click();
	presets.resolve(official);
	await expect.element(button('Preset 0')).toBeVisible();
	await expect.element(button('Use default')).toHaveAttribute('aria-pressed', 'true');
	await button('Preset 0').click();
	await button('Orchard').click();
	await expect.element(button('From template')).toHaveAttribute('aria-pressed', 'true');
	await button('Use default').click();
	await button('Save design').click();
	expect(mocks.saveDesign).toHaveBeenCalledWith({
		did,
		rkey: 'event',
		privateEvent: false,
		cid: 'old',
		pin
	});
});

it('keeps a folder choice through publication without requesting pixels', async () => {
	const mount = folderRuntime();
	mocks.uploadPage.mockResolvedValue({ ...pin, name: 'Garden', supportsPreview: true });
	await render(InvitationDesign, publicData);
	await openFolder();
	await button('From template').click();
	await button('Use default').click();
	await button('Publish template').click();
	await expect.element(button('Use default')).toHaveAttribute('aria-pressed', 'true');
	expect(mount).toHaveBeenCalledTimes(1);
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	await button('Save design').click();
	expect(mocks.saveDesign).toHaveBeenCalledWith({
		did,
		rkey: 'event',
		privateEvent: false,
		cid: 'old',
		pin
	});
});

it('defaults new capable choices to one generation on save, then resets explicitly', async () => {
	const requests = fakePlayer();
	mocks.ownPages.mockResolvedValue({
		choices: [{ name: 'Orchard', ...pin, supportsPreview: true }],
		allowed: true
	});
	await render(InvitationDesign, publicData);
	await expect.element(button('Orchard')).toBeVisible();
	expect(button('From template').query()).toBeNull();
	await button('Orchard').click();
	await expect.element(button('From template')).toHaveAttribute('aria-pressed', 'true');
	await expect.element(page.getByText('Generates when you save.')).toBeVisible();
	expect(requests).toHaveLength(0);
	const save = button('Save design').element() as HTMLButtonElement;
	save.click();
	save.click();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	await expect.poll(() => requests.length).toBe(1);
	await expect.element(button('Save design')).toBeDisabled();
	const { payload, onPayload } = requests[0];
	expect(payload).toEqual({
		type: 'render-preview',
		requestId: expect.any(String),
		width: 1200,
		height: 630
	});
	expect(mocks.bridge.mock.calls[0][0]).toEqual({
		network: 'standard',
		access: 'context',
		params: { record: publicData.details.uri, value: publicData.details.value, cid: 'old' }
	});
	onPayload({ type: 'preview-error', requestId: 'stale' });
	onPayload({ type: 'other', requestId: payload.requestId });
	onPayload({ type: 'preview-image', requestId: payload.requestId, image: await png() });
	onPayload({ type: 'preview-error', requestId: payload.requestId });
	await expect.element(preview).toBeVisible();
	expect(mocks.saveDesign).toHaveBeenCalledTimes(1);
	expect(mocks.saveDesign.mock.calls[0][0].pin).toEqual(pin);
	expect(requests).toHaveLength(1);
	const url = (preview.element() as HTMLImageElement).src;
	const pixels = await (await fetch(url)).arrayBuffer();
	const { linkPreview } = mocks.saveDesign.mock.calls[0][0];
	expect(linkPreview.mode).toBe('generated');
	expect(linkPreview.image).toBeInstanceOf(File);
	expect(await linkPreview.image.arrayBuffer()).toEqual(pixels);
	await button('Use default').click();
	expect(mocks.saveDesign).toHaveBeenCalledTimes(1);
	await button('Save design').click();
	expect(mocks.saveDesign).toHaveBeenLastCalledWith({
		...{ did, pin, rkey: 'event', cid: 'new', privateEvent: false },
		linkPreview: { mode: 'default' }
	});
});

it('retries generation for an unknown template and reuses validated pixels after a failed write', async () => {
	const requests = fakePlayer();
	await render(InvitationDesign, publicData);
	await button('Orchard').click();
	await expect.element(button('Use default')).toHaveAttribute('aria-pressed', 'true');
	await button('From template').click();
	expect(requests).toHaveLength(0);
	await button('Save design').click();
	await expect.poll(() => requests.length).toBe(1);
	requests[0].onPayload({ type: 'preview-error', requestId: requests[0].payload.requestId });
	await expect.element(page.getByText('Retry with Save design', { exact: false })).toBeVisible();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	mocks.saveDesign.mockRejectedValueOnce(Error());
	await button('Save design').click();
	await expect.poll(() => requests.length).toBe(2);
	requests[1].onPayload({
		type: 'preview-image',
		requestId: requests[1].payload.requestId,
		image: await png()
	});
	await expect.element(page.getByText('Could not save.', { exact: false })).toBeVisible();
	await expect.element(preview).toBeVisible();
	await button('Save design').click();
	await expect.element(page.getByText('Invitation saved.')).toBeVisible();
	expect(requests).toHaveLength(2);
	expect(mocks.saveDesign).toHaveBeenCalledTimes(2);
	const [first, retry] = mocks.saveDesign.mock.calls.map(([input]) => input.linkPreview.image);
	expect(await retry.arrayBuffer()).toEqual(await first.arrayBuffer());
});

it('locks the selection and discards late replies on teardown', async () => {
	const requests = fakePlayer();
	const view = await render(InvitationDesign, { ...publicData, pin });
	await button('From template').click();
	await button('Save design').click();
	await expect.poll(() => requests.length).toBe(1);
	await expect.element(button('Remove')).toBeDisabled();
	await expect.element(button('Cancel')).toBeDisabled();
	await expect.element(button('Orchard')).toBeDisabled();
	await view.unmount();
	requests[0].onPayload({
		type: 'preview-image',
		requestId: requests[0].payload.requestId,
		image: await png()
	});
	await new Promise(requestAnimationFrame);
	expect(mocks.saveDesign).not.toHaveBeenCalled();
});

it('expires an unsupported generation and lets the host retry or reset a missing saved preview', async () => {
	const requests = fakePlayer();
	await render(InvitationDesign, {
		...publicData,
		pin,
		linkPreview: { mode: 'uploaded', url: 'data:image/png;base64,AAAA' }
	});
	await expect.element(page.getByText('Saved preview unavailable.')).toBeVisible();
	const timeouts = vi.spyOn(window, 'setTimeout');
	try {
		await button('From template').click();
		await button('Save design').click();
		await expect.poll(() => requests.length).toBe(1);
		const deadline = timeouts.mock.calls.find(([, ms]) => ms === 15000)?.[0];
		expect(deadline).toBeTypeOf('function');
		if (typeof deadline === 'function') deadline();
	} finally {
		timeouts.mockRestore();
	}
	await expect
		.element(page.getByText('The preview took too long.', { exact: false }))
		.toBeVisible();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	await button('Save design').click();
	await expect.poll(() => requests.length).toBe(2);
	expect(requests[0].payload.requestId).not.toBe(requests[1].payload.requestId);
	requests[0].onPayload({
		type: 'preview-image',
		requestId: requests[0].payload.requestId,
		image: await png()
	});
	requests[1].onPayload({ type: 'preview-error', requestId: requests[1].payload.requestId });
	await button('Use default').click();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	await button('Save design').click();
	expect(mocks.saveDesign.mock.calls[0][0].linkPreview).toEqual({ mode: 'default' });
});

it('ignores a queued player stop after its render request has resolved', async () => {
	mocks.runtime.mockResolvedValue({
		dataRequest: true,
		Player: (
			_: unknown,
			props: {
				dataRequest?: { payload: { requestId: string }; onPayload: (reply: unknown) => void };
				onstop: () => void;
			}
		) => {
			if (!props.dataRequest) return;
			const request = props.dataRequest;
			const stop = props.onstop;
			queueMicrotask(() => {
				stop();
				request.onPayload({ type: 'preview-error', requestId: request.payload.requestId });
			});
		},
		host: { stopAll: vi.fn() }
	});
	await render(InvitationDesign, { ...publicData, pin });
	await button('From template').click();
	await button('Save design').click();
	await expect
		.element(page.getByText('This template could not generate', { exact: false }))
		.toBeVisible();
	await expect.element(button('Save design')).toBeEnabled();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
});

it('reports an unusable generated image separately from a refusal', async () => {
	const requests = fakePlayer();
	await render(InvitationDesign, { ...publicData, pin });
	await button('From template').click();
	await button('Save design').click();
	await expect.poll(() => requests.length).toBe(1);
	requests[0].onPayload({
		type: 'preview-image',
		requestId: requests[0].payload.requestId,
		image: await png(1199)
	});
	await expect
		.element(page.getByText('This template returned an unusable image.', { exact: false }))
		.toBeVisible();
	expect(preview.query()).toBeNull();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	await expect.element(button('Save design')).toBeEnabled();
});

it('allows a center-cropped upload without player support and keeps the draft on save failure', async () => {
	await render(InvitationDesign, { ...publicData, pin });
	await button('From template').click();
	await button('Save design').click();
	await expect
		.element(page.getByText('The preview stopped before it finished.', { exact: false }))
		.toBeVisible();
	const canvas = new OffscreenCanvas(100, 100);
	const ctx = canvas.getContext('2d')!;
	ctx.fillStyle = 'red';
	ctx.fillRect(0, 20, 100, 60);
	const input = document.querySelector<HTMLInputElement>('input[accept="image/jpeg,image/png"]')!;
	Object.defineProperty(input, 'files', {
		value: [new File([await canvas.convertToBlob()], 'original.png', { type: 'image/png' })]
	});
	input.dispatchEvent(new Event('change', { bubbles: true }));
	await expect.element(preview).toBeVisible();
	expect(mocks.saveDesign).not.toHaveBeenCalled();
	mocks.saveDesign.mockRejectedValueOnce(Error());
	await button('Save design').click();
	await expect.element(page.getByText('Could not save.', { exact: false })).toBeVisible();
	const { mode, image } = mocks.saveDesign.mock.calls[0][0].linkPreview;
	expect(mode).toBe('uploaded');
	expect(image.name).toBe('preview.png');
	const bitmap = await createImageBitmap(image);
	expect([bitmap.width, bitmap.height]).toEqual([1200, 630]);
	ctx.drawImage(bitmap, 0, 0);
	bitmap.close();
	expect([...ctx.getImageData(0, 0, 1, 1).data]).toEqual([255, 0, 0, 255]);
	const url = (preview.element() as HTMLImageElement).src;
	const revoke = vi.spyOn(URL, 'revokeObjectURL');
	try {
		await button('Cancel').click();
		expect(preview.query()).toBeNull();
		expect(revoke).toHaveBeenCalledWith(url);
	} finally {
		revoke.mockRestore();
	}
});

it('strips WebKit canvas eXIf before decoding and saving, but rejects corrupt or late chunks', async () => {
	// CRC-valid PNG chunk with a minimal TIFF header and empty directory.
	const exif = Uint8Array.from(atob('AAAADmVYSWZNTQAqAAAACAAAAAAAAADSU5M='), (c) =>
		c.charCodeAt(0)
	);
	const source = await png();
	const insert = (offset: number) =>
		new Blob([source.slice(0, offset), exif, source.slice(offset)], { type: 'image/png' });
	const reply = (image: Blob) =>
		generatedImage({ type: 'preview-image', requestId: 'id', image }, 'id');
	const webkit = insert(33);
	const encode = vi.spyOn(OffscreenCanvas.prototype, 'convertToBlob').mockResolvedValue(webkit);
	try {
		const generated = await reply(webkit);
		const uploaded = await uploadImage(new File([source], 'image.png', { type: source.type }));
		for (const image of [generated, uploaded]) {
			const view = new DataView(await image.arrayBuffer());
			for (let offset = 8; offset < view.byteLength; offset += 12 + view.getUint32(offset)) {
				expect([0x49484452, 0x49444154, 0x49454e44]).toContain(view.getUint32(offset + 4));
			}
		}
		await expect(reply(insert(source.size - 12))).rejects.toThrow();
		exif[exif.length - 1] ^= 1;
		await expect(reply(insert(33))).rejects.toThrow();
		expect(encode).toHaveBeenCalledTimes(2);
	} finally {
		encode.mockRestore();
	}
});

it('strips a CRC-valid Firefox deBG only immediately before IEND', async () => {
	const source = await png();
	const chunk = Uint8Array.from(atob('AAAABGRlQkd0ZXN0uXWcRA=='), (c) => c.charCodeAt(0));
	const insert = (offset: number) =>
		new Blob([source.slice(0, offset), chunk, source.slice(offset)], { type: 'image/png' });
	const reply = (image: Blob) =>
		generatedImage({ type: 'preview-image', requestId: 'id', image }, 'id');
	const firefox = insert(source.size - 12);
	const encode = vi.spyOn(OffscreenCanvas.prototype, 'convertToBlob').mockResolvedValue(firefox);
	try {
		const clean = await reply(firefox);
		const view = new DataView(await clean.arrayBuffer());
		for (let offset = 8; offset < view.byteLength; offset += 12 + view.getUint32(offset)) {
			expect([0x49484452, 0x49444154, 0x49454e44]).toContain(view.getUint32(offset + 4));
		}
		await expect(reply(insert(33))).rejects.toThrow();
		chunk[chunk.length - 1] ^= 1;
		await expect(reply(insert(source.size - 12))).rejects.toThrow();
		expect(encode).toHaveBeenCalledTimes(1);
	} finally {
		encode.mockRestore();
	}
});

it('rejects untrusted replies before bitmap decoding', async () => {
	const image = await png();
	const valid = { type: 'preview-image', requestId: 'id', image };
	const damaged = new Uint8Array(await image.arrayBuffer());
	damaged[31] ^= 1;
	const decode = vi.spyOn(globalThis, 'createImageBitmap');
	try {
		for (const fields of [
			{ requestId: 'old' },
			{ type: 'other' },
			{ extra: true },
			{ image: new Blob([image]) },
			{ image: new Blob([damaged], { type: 'image/png' }) },
			{ image: new Blob([new Uint8Array(2 * 1024 * 1024 + 1)], { type: 'image/png' }) },
			{ image: new Blob([image, 'bad'], { type: 'image/png' }) },
			{ image: await png(10) }
		]) {
			await expect(generatedImage({ ...valid, ...fields }, 'id')).rejects.toThrow();
		}
		expect(decode).not.toHaveBeenCalled();
	} finally {
		decode.mockRestore();
	}
});

it('prefers the declared local screenshot over scripted invitation fallback content', () => {
	const result = staticPreview({
		name: 'Bloom',
		scopes: [],
		screenshots: [{ src: '/art/link%20preview.webp' }],
		files: [
			{
				path: 'index.html',
				bytes: new TextEncoder().encode('<p>Invitation unavailable.</p><script>run()</script>')
			},
			{ path: 'art/link preview.webp', bytes: new Uint8Array([1, 2, 3]) }
		]
	});
	expect(result).toContain('data:image/webp;base64,AQID');
	expect(result).toContain("default-src 'none'");
	expect(result).not.toMatch(/unavailable|run\(/);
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
