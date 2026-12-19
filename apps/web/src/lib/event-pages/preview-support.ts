import type { Folder } from './folder';
import { pinned, presetPublisher, type PageRef } from './page';

// Apps discovery has no preview capability flag. Add a publisher rkey and its RECORD
// CID only after verifying render-preview on that exact release, not its manifest.
const presets = new Map([
	['3n4yhy4sjss23', 'bafyreiabpcmxpejxzsfqluyzlqha7p36khybyh7wkqi6xd545ghl6hknry'],
	['3n4yhy4skm2zx', 'bafyreib4eyokfwfsvjkalygyklmqdaxsk6pm4lgv3xiiosukbtwmfav37a'],
	['3n4yhy4skq6dq', 'bafyreibxhlwq74hnl2skgyt7gaq3m6amjppr2dwlfeutbvb535b7qrslba'],
	['3n4yhy4sksy7p', 'bafyreiamaaltmz3aodkjz2zsnzraiszgtybys772hvxuswwxcqfo45tqou'],
	['3n4yhy4skwupf', 'bafyreifac5g74ve5whhehiud5ivucsfo3mhobnpqcgsiqeu5v55lno3o5e'],
	['3n4yhy4skzbo7', 'bafyreigfkv46ypxlgxocdo6jgxvje64d3oaqpppvfafvomezwnuvwhpcwy'],
	['3n4yhy4sl4b4x', 'bafyreifyuut6z5lqgtalx7skppcvjjj77llyibxprpa3zxfh5nlbociixi'],
	['3n4yhy4sl6ig4', 'bafyreibwixbu2rtvcdigjdotbz7jlrxb2tzuwlwfd74paoehnemotoamqi']
]);

// Recognize the invitations builder's export/bridge.js prefix and draw export
// without importing either file. Unknown builds can still opt in manually.
function hasBridge(folder: Folder) {
	const page = folder.files.find((file) => file.path === 'page.js');
	const renderer = folder.files.find((file) => file.path === 'renderer.js');
	if (!page || !renderer) return false;
	const decoder = new TextDecoder();
	const bridge = decoder.decode(page.bytes.subarray(0, 4096));
	return (
		bridge.includes("const {draw} = await import('./renderer.js');") &&
		bridge.includes(
			"if (used || type !== 'render-preview' || width !== 1200 || height !== 630 ||"
		) &&
		bridge.includes("sendData({type:'preview-image', requestId, image});") &&
		/export \{[a-zA-Z0-9]+ as draw\};\s*$/.test(decoder.decode(renderer.bytes.slice(-128)))
	);
}

// A public design editor default only. Never grants permissions or validates an attachment.
export function supportsLinkPreview(selection: PageRef | Folder, did: string): boolean {
	if ('files' in selection) return hasBridge(selection);
	const pin = pinned(selection, did);
	if (!pin) return false;
	if (pin.did === presetPublisher) return presets.get(pin.rkey) === pin.cid;
	return pin.did === did && 'supportsPreview' in selection && selection.supportsPreview === true;
}
