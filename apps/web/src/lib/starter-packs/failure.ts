import { PackTimeout } from './deadline';

export type Stage =
	| 'scheduler'
	| 'login'
	| 'mappings'
	| 'commit'
	| 'source'
	| 'mapping'
	| 'items'
	| 'metadata'
	| 'write'
	| 'flush';

// Closed set only. Never retain provider text, including arbitrary XRPC error names.
function category(status: number, code?: string) {
	if (status === 429 || code === 'RateLimitExceeded') return 'rate-limit';
	if (
		status === 401 ||
		status === 403 ||
		code === 'ExpiredToken' ||
		code === 'InvalidToken' ||
		code === 'AuthRequired'
	)
		return 'denied';
	if (status >= 500) return 'server';
	return status >= 400 ? 'client' : 'other';
}

export class RepositoryRejection extends Error {
	readonly category;
	readonly retryMs: number;
	readonly shared: boolean;
	constructor(
		readonly stage: Stage,
		{ status, headers, data }: { status: number; headers: Headers; data?: { error: string } }
	) {
		super(
			stage === 'write'
				? 'Starter-pack write rejected'
				: stage === 'items' || stage === 'mappings'
					? 'Could not list records'
					: 'Could not read repository'
		);
		this.category = category(status, data?.error);
		const retry = headers.get('retry-after')?.trim() ?? '';
		const delay = /^\d+$/.test(retry)
			? Number(retry) * 1000
			: /GMT$/i.test(retry)
				? Date.parse(retry) - Date.now()
				: 0;
		this.retryMs = Math.min(86_400_000, Math.max(0, delay || 0));
		this.shared = this.retryMs > 0 || ['denied', 'rate-limit', 'server'].includes(this.category);
	}
}

export function reportFailure(stage: Stage, error: unknown) {
	console.error({
		message: 'packs.failed',
		stage: error instanceof RepositoryRejection ? error.stage : stage,
		category: error instanceof RepositoryRejection ? error.category : 'other',
		timeout:
			error instanceof PackTimeout
				? error.scope
				: error instanceof DOMException && error.name === 'TimeoutError'
					? 'request'
					: 'none'
	});
}
