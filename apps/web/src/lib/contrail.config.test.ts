import { describe, expect, it } from 'vitest';
import { resolveConfig } from '@atmo-dev/contrail';
import { config } from './contrail.config';

describe('Contrail configuration', () => {
	it('resolves without feeds, follow collection, service auth, or external search consumers', () => {
		const resolved = resolveConfig(config);
		expect(resolved.moderation?.reports).toBe(false);
		expect(resolved.serviceAuth).toBeUndefined();
		expect(resolved.feeds).toBeUndefined();
		expect('follow' in resolved.collections).toBe(false);
		expect('sinks' in resolved).toBe(false);
		// The change outbox is gone from contrail, which now refuses to start with the setting.
		expect('changes' in config).toBe(false);
	});
	it('keeps discoverability in the public listing pipeline', async () => {
		const pipeline = config.collections.event.pipelineQueries!.listDiscoverable;
		// The pipeline makes sure the table its copy filter names exists.
		const statements: string[] = [];
		const db = {
			prepare: (sql: string) => (statements.push(sql), {}),
			batch: async () => []
		};
		const result = await pipeline(db as never, new URLSearchParams(), config);
		expect(result.conditions?.join(' ')).toContain('preferences.showInDiscovery');
		expect(result.conditions?.join(' ')).toContain('FROM event_dedup');
		expect(statements.join(' ')).toContain('CREATE TABLE IF NOT EXISTS event_dedup');
		// Popular and the legacy total minimum both leave the copy check off.
		for (const [filter, popular] of [
			['rsvpsGoingCountMin=4', true],
			['rsvpsCountMin=2', false]
		] as const) {
			const source = await pipeline(db as never, new URLSearchParams(filter), config);
			const sql = source.conditions?.join(' ');
			expect(sql).toContain('preferences.showInDiscovery');
			expect(sql).toContain('parentEvent.uri');
			expect(sql).not.toContain('event_dedup');
			expect(sql).not.toContain('records_rsvp');
			expect(source.conditions?.includes('r.count_rsvp_going >= 4')).toBe(popular);
		}
		// Other Going minima keep their own bound and the normal copy policy.
		const other = await pipeline(db as never, new URLSearchParams('rsvpsGoingCountMin=3'), config);
		expect(other.conditions?.join(' ')).toContain('FROM event_dedup');
		expect(other.conditions?.join(' ')).not.toContain('count_rsvp_going');
	});
	it('keeps authored and conference-talk filters server owned', async () => {
		const queries = config.collections.event.pipelineQueries!;
		const authored = await queries.listAuthored(undefined as never, new URLSearchParams(), config);
		expect(authored.conditions?.join(' ')).toContain('NOT');
		expect(authored.conditions?.join(' ')).toContain('parentEvent.uri');
		const talks = await queries.listTalks(
			undefined as never,
			new URLSearchParams('parentUri=at://example/c/key'),
			config
		);
		expect(talks.params).toEqual(['at://example/c/key']);
	});
});
