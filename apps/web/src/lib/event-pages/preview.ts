import { resource, screenshotPath, type Folder } from './folder';

// A static proof, not a local tile runtime. Parse in an inert template and copy only
// layout elements into a new document. Never attach the input nodes to this page.
export function staticPreview(folder: Folder) {
	const decode = new TextDecoder();
	const assets = new Map(folder.files.map((file) => [file.path, file.bytes]));
	const output = document.implementation.createHTMLDocument('');
	const csp = output.createElement('meta');
	csp.httpEquiv = 'Content-Security-Policy';
	csp.content =
		"default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
	output.head.insertBefore(csp, output.head.firstChild);
	let remaining = 12 * 1024 * 1024;
	function local(path: string) {
		return path.replace(/^\.?\//, '').split(/[?#]/)[0];
	}
	function image(path: string) {
		const bytes = assets.get(path);
		if (!bytes || bytes.length > remaining || !/\.(png|jpe?g|webp|gif)$/i.test(path)) return '';
		remaining -= bytes.length;
		let raw = '';
		for (let i = 0; i < bytes.length; i += 8192)
			raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
		return `data:${resource(path).type};base64,${btoa(raw)}`;
	}
	// Scripted invitations often contain only an unavailable message until the host connects.
	// Use declared local artwork before parsing that HTML or copying any of its styles.
	for (const shot of folder.screenshots ?? []) {
		const file = screenshotPath(shot.src);
		if (!file) continue;
		const src = image(decodeURIComponent(file.url.slice(1)));
		if (!src) continue;
		const img = output.createElement('img');
		img.src = src;
		img.alt = folder.name;
		img.style.cssText = 'display:block;width:100%;height:100vh;object-fit:contain';
		output.body.style.margin = '0';
		output.body.appendChild(img);
		return '<!doctype html>' + output.documentElement.outerHTML;
	}
	const source = document.createElement('template');
	source.innerHTML = decode.decode(assets.get('index.html'));
	function copy(parent: HTMLElement, node: Node) {
		if (node.nodeType === Node.TEXT_NODE) parent.append(node.textContent ?? '');
		if (!(node instanceof Element)) return;
		const tag = node.localName;
		if (tag === 'style' || (tag === 'link' && node.getAttribute('rel') === 'stylesheet')) {
			const stylesheet = assets.get(local(node.getAttribute('href') ?? ''));
			if (tag === 'link' && (!stylesheet || stylesheet.length > remaining)) return;
			if (stylesheet) remaining -= stylesheet.length;
			const css = tag === 'style' ? node.textContent : decode.decode(stylesheet);
			const style = output.createElement('style');
			// Raw-text style contents must not be able to close the tag when serialized.
			style.textContent = css?.replaceAll('<', '\\3c ') ?? '';
			output.head.appendChild(style);
			return;
		}
		if (
			!/^(main|section|article|header|footer|div|span|h[1-6]|p|small|b|i|em|strong|br|hr|img|figure|figcaption|button|a|ul|ol|li|time|label|address|blockquote)$/.test(
				tag
			)
		)
			return;
		const element = output.createElement(tag);
		for (const key of ['class', 'id', 'style', 'width', 'height', 'alt']) {
			const value = node.getAttribute(key);
			if (value) element.setAttribute(key, value);
		}
		if (tag === 'img') element.setAttribute('src', image(local(node.getAttribute('src') ?? '')));
		for (const child of node.childNodes) copy(element, child);
		parent.appendChild(element);
	}
	for (const child of source.content.childNodes) copy(output.body, child);
	if (!output.body.textContent?.trim() && !output.body.querySelector('img[src^="data:"]')) {
		const artwork = folder.files.find((file) =>
			/(?:^|\/)(preview|cover|poster)\.(png|jpe?g|webp)$/i.test(file.path)
		);
		if (!artwork) return null;
		const img = output.createElement('img');
		img.src = image(artwork.path);
		img.style.width = '100%';
		output.body.replaceChildren(img);
	}
	return '<!doctype html>' + output.documentElement.outerHTML;
}
