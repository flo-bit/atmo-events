import { env } from 'cloudflare:workers';
import { createSqliteDatabase } from '@atmo-dev/contrail/sqlite';
import { recordCid } from '@atmo-dev/groups/space';
import type { GroupReadList } from '@atmo-dev/contrail-groups';
import { GROUP, CALENDAR, type fakeCalendar } from './group-calendar';
/** The most records the index reads in one page of a list. */
const PAGE = 200;
/** A failure the fake index gives when told of a write, as the real one may: the write itself was
 *  already taken. Cleared by a test that sets it. */
export const indexFault: { changed: Error | null } = { changed: null };
/** What the fake index was told changed, oldest first. A test that reads it empties it first. */
export const indexTold: Record<string, unknown>[] = [];
/** Simulate the authorized lists at the index boundary, retaining the real PDS write fixture. */
export function projectedCalendar(state: ReturnType<typeof fakeCalendar>['state']) {
	// Keep the real leave guard available alongside this simulated index.
	if (!env.GROUPS_DB) Object.assign(env, { GROUPS_DB: createSqliteDatabase(':memory:') });
	return {
		ready: async () => {},
		async recheck(prior: {
			view: { userDid: string; group: string; space: string };
			revision: string;
		}) {
			const now = await this.read(prior.view);
			if (!now.read) return now.reason;
			return now.revision === prior.revision ? 'same' : 'changed';
		},
		changed: async (input: Record<string, unknown>) => {
			indexTold.push(input);
			if (indexFault.changed) throw indexFault.changed;
		},
		open: async () => ({ read: false, reason: 'refused' }),
		async read({
			userDid,
			group,
			space,
			lists = []
		}: {
			userDid: string;
			group: string;
			space: string;
			lists?: GroupReadList[];
		}) {
			if (group !== GROUP) return new Promise<never>(() => {});
			if (state.indexUnavailable) return { read: false, reason: 'unavailable' };
			if (!state.readers.has(userDid) || !state.policy) return { read: false, reason: 'closed' };
			return {
				read: true,
				revision: state.revision,
				view: { userDid, group, space, target: { published: { policy: state.policy } } },
				lists: await Promise.all(
					lists.map(async ({ collection, did, limit = PAGE, pages = 1, more, filterIn }) => {
						const entries = collection.endsWith('.event')
							? [
									...[...state.events].map(([key, value]) => [GROUP + '/' + key, value] as const),
									...state.memberEvents
								]
							: [...state.rsvps];
						const rows = entries.filter(
							([key]) =>
								(!did || key.startsWith(did + '/')) && !state.offWriters.has(key.split('/')[0])
						);
						// Whole pages, read on while there are more, the list allows more and `more` says so.
						const found = (await listed(rows, collection)).filter(({ uri, value }) => {
							if (!filterIn) return true;
							const target =
								filterIn.field === 'subject.uri'
									? (value as { subject?: { uri?: string } }).subject?.uri
									: uri;
							return target && filterIn.values.includes(target);
						});
						const size = Math.min(limit, PAGE);
						for (let read = 1; ; read++) {
							const records = found.slice(0, read * size);
							const last = records.length >= found.length;
							if (last || read >= pages || !(more?.(records) ?? true))
								return { records, after: !last };
						}
					})
				)
			};
		}
	};
}

/** The records of each `<did>/<rkey>` row, as the index lists them. */
function listed(rows: (readonly [string, unknown])[], collection: string) {
	return Promise.all(
		rows.map(async ([key, value]) => {
			const [author, rkey] = key.split('/');
			return {
				did: author,
				rkey,
				value,
				cid: await recordCid(value as Record<string, unknown>),
				timeUs: 0,
				uri: [CALENDAR, author, collection, rkey].join('/')
			};
		})
	);
}
