import { expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { pageScopes, readFolder } from '#lib/event-pages/folder.js';
import Guide from './+page.svelte';
import prompt from './prompt.txt?raw';
import '../../../../app.css';

it('offers the same prompt manually on denial and announces a successful retry', async () => {
	const writeText = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValue(undefined);
	Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
	try {
		await page.viewport(320, 568);
		await render(Guide);
		expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(320);
		const copy = page.getByRole('button', { name: 'Copy prompt' });
		await copy.click();
		await expect.element(page.getByRole('alert')).toBeVisible();
		await expect.element(page.getByRole('textbox')).toHaveValue(prompt);
		await copy.click();
		expect(writeText).toHaveBeenLastCalledWith(prompt);
		await expect.element(page.getByRole('status')).toHaveTextContent('Prompt copied.');
		expect(page.getByRole('textbox').query()).toBeNull();
	} finally {
		Reflect.deleteProperty(navigator, 'clipboard');
	}
});

it('provides a manifest accepted by the invitation folder picker', async () => {
	const manifest = prompt.match(/^\{\n[\s\S]*?^\}$/m)![0];
	const folder = await readFolder(
		[
			new File([manifest], 'manifest.json'),
			new File(['<main></main>'], 'index.html'),
			new File(['image'], 'preview.webp')
		],
		(file) => `tile/${file.name}`
	);
	expect(folder.scopes).toEqual(pageScopes);
	expect(folder.screenshots).toEqual([{ src: '/preview.webp', sizes: '640x320' }]);
});
