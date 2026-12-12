// Who a sign-out is for, read before the sign-in library runs: this site answers sign-out itself
// (hooks.server.ts), ahead of the library, so the library has restored no session to ask. Its
// signed `did` cookie is checked as @svelte-atproto/oauth 0.8.0 checks it: `<value>.<signature>`,
// the signature an HMAC-SHA256 of the value under COOKIE_SECRET, base64url; the value a JSON
// object naming the `did`. A cookie in any other form names no one, so nothing is done for it.

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | null {
	try {
		const bytes = atob(text.replace(/-/g, '+').replace(/_/g, '/'));
		return Uint8Array.from(bytes, (c) => c.charCodeAt(0));
	} catch {
		return null;
	}
}

/** The DID the signed `did` cookie names, or null when there is none, it does not verify under
 *  `secret`, or it names none. Its expiry is not read: a sign-out is for whoever it names. */
export async function signedInDid(
	cookies: { get(name: string): string | undefined },
	secret: string
): Promise<string | null> {
	const signed = cookies.get('did');
	const at = signed?.lastIndexOf('.') ?? -1;
	if (!signed || at < 0 || !secret) return null;
	const value = signed.slice(0, at);
	const signature = fromBase64Url(signed.slice(at + 1));
	if (!signature) return null;
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['verify']
	);
	if (!(await crypto.subtle.verify('HMAC', key, signature, new TextEncoder().encode(value)))) {
		return null;
	}
	try {
		const did = (JSON.parse(value) as { did?: unknown } | null)?.did;
		return typeof did === 'string' && did.startsWith('did:') ? did : null;
	} catch {
		return null;
	}
}
