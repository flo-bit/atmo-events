/** Leave a service gap between expensive statements, not a transaction or a
 * cross-job lock. Measure binding wall time separately from the intentional gaps. */
export class SnapshotReads {
	private reads = 0;
	private maxReadMs = 0;
	private totalReadMs = 0;
	private gapMs = 0;
	outcome: 'failed' | 'fenced' | 'published' = 'failed';

	async read<T>(query: () => Promise<T>): Promise<T> {
		if (this.reads) {
			const before = Date.now();
			await new Promise((resolve) => setTimeout(resolve, 75));
			this.gapMs += Date.now() - before;
		}
		this.reads++;
		const start = Date.now();
		try {
			return await query();
		} finally {
			const elapsed = Date.now() - start;
			this.maxReadMs = Math.max(this.maxReadMs, elapsed);
			this.totalReadMs += elapsed;
		}
	}

	published(changes: number) {
		this.outcome = changes === 1 ? 'published' : 'fenced';
		if (this.outcome === 'fenced') throw new Error('Snapshot lease lost');
	}

	report(job: 'topics' | 'cities') {
		console.info({
			message: 'cron.snapshot',
			job,
			outcome: this.outcome,
			reads: this.reads,
			maxReadMs: this.maxReadMs,
			totalReadMs: this.totalReadMs,
			gapMs: this.gapMs
		});
	}
}
