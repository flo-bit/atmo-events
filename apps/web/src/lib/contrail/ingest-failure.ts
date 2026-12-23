export function classifyIngestFailure(_error: unknown): { failure: string; upstreamStatus?: number } {
	return { failure: 'other' };
}
