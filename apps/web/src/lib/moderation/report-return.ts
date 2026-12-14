import type { ReportSubject } from './reporting';

const key = 'rsvp:report-return';

/** No draft, DID or subject in storage. The fragment alone cannot resume a report. */
async function fingerprint(nonce: string, viewer: string, subject: ReportSubject, version: string) {
	const identity = 'did' in subject ? [subject.did] : [subject.uri, subject.cid];
	const bytes = new TextEncoder().encode(
		JSON.stringify([nonce, location.pathname, viewer, identity, version])
	);
	return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))).join('.');
}

export async function beginReport(viewer: string, subject: ReportSubject, version: string) {
	const nonce = crypto.randomUUID();
	const hash = await fingerprint(nonce, viewer, subject, version);
	const saved = JSON.stringify({ hash, at: Date.now() });
	sessionStorage.setItem(key, saved);
	return {
		returnTo: `${location.pathname}#report-${nonce}`,
		clear() {
			if (sessionStorage.getItem(key) === saved) sessionStorage.removeItem(key);
		}
	};
}

export async function resumeReport(viewer: string, subject: ReportSubject, version: string) {
	const nonce = /^#report-([a-f0-9-]{36})$/.exec(location.hash)?.[1];
	if (!nonce) return false;
	try {
		const saved = sessionStorage.getItem(key);
		sessionStorage.removeItem(key);
		if (!saved || new URL(location.href).searchParams.has('error')) return false;
		const { hash, at } = JSON.parse(saved);
		return (
			at <= Date.now() &&
			Date.now() - at < 600_000 &&
			hash === (await fingerprint(nonce, viewer, subject, version))
		);
	} catch {
		return false;
	}
}
