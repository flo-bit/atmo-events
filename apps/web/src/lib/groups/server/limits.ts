// How long a page waits, and how long an isolate keeps what it read.

/** `reading`'s answer, or what `late` gives (or throws) once `ms` pass first. `reading` goes on
 *  either way, so a caller that wants it finished hands it on (`waitUntil`). */
export async function within<T, L>(reading: Promise<T>, ms: number, late: () => L): Promise<T | L> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeUp = new Promise<L>((resolve, reject) => {
		timer = setTimeout(
			() => {
				try {
					resolve(late());
				} catch (e) {
					reject(e);
				}
			},
			Math.max(0, ms)
		);
	});
	try {
		return await Promise.race([reading, timeUp]);
	} finally {
		clearTimeout(timer);
	}
}

/** A small map in this isolate that forgets: each entry `ttlMs` after it was set, and past `max`
 *  entries the one set longest ago. */
export function ttlCache<T>(ttlMs: number, max: number) {
	const entries = new Map<string, { until: number; value: T }>();
	return {
		get(key: string): T | undefined {
			const kept = entries.get(key);
			return kept && kept.until > Date.now() ? kept.value : undefined;
		},
		set(key: string, value: T): void {
			entries.delete(key);
			entries.set(key, { until: Date.now() + ttlMs, value });
			while (entries.size > max) entries.delete(entries.keys().next().value!);
		},
		delete: (key: string) => void entries.delete(key),
		clear: () => entries.clear()
	};
}
