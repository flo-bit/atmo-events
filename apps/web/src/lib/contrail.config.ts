import type { ContrailConfig } from '@atmo-dev/contrail';
import { discoverableSql, POPULAR_FILTER } from './contrail/discoverability';
import { moderationConfig } from './moderation/config';
import { cityConditions } from './server/cities';
import { ensureEventDedupSchema, notDuplicateSql } from './server/event-duplicates';
import { hasParentEventSql, parentEventSql } from './legacy-conference';
import { DECLARATION_COLLECTION } from './groups/ids';
import { declaredSource, searchTerm } from './groups/server/declared';

const MAX_CITY_HYDRATION_URIS = 60;

// Missing preferences default to discoverable. All discovery pipelines share
// this predicate; Contrail additionally applies current moderation visibility.
const DISCOVERABLE_CONDITION = discoverableSql('r.record');
// Talks and other child events are reached through their parent event, so
// discovery and authored listings show top-level events only.
const TOP_LEVEL_CONDITION = `NOT ${hasParentEventSql('r.record')}`;

export const config: ContrailConfig = {
	namespace: 'rsvp.atmo',
	// Pin this projection generation to its captured Jetstream continuity epoch.
	orderedSource: { source: 'jetstream', epoch: 'atmo-events-records-g20261124' },
	// Enable the rsvp.atmo.notifyOfUpdate endpoint. The client calls it after
	// writing records to the PDS so contrail re-fetches and indexes them
	// immediately instead of waiting for the jetstream.
	notify: true,
	// Refresh the SQLite query planner's statistics on a schedule so
	// multi-predicate reads (e.g. rsvp.listRecords filtered by subject.uri +
	// status) pick the selective index instead of the planner's default
	// heuristic — measured ~50x fewer rows read. Runs in the ingest cycle, gated
	// to once/24h via a persisted timestamp, bounded by PRAGMA analysis_limit so
	// it can't blow D1's per-query CPU budget. Defaults are fine.
	maintenance: { optimize: true },
	// Reports use the app's authenticated sessions, not public report XRPCs.
	moderation: moderationConfig({
		MODERATOR_DIDS: globalThis.process?.env.MODERATOR_DIDS,
		MODERATION_SOURCE_DIDS: globalThis.process?.env.MODERATION_SOURCE_DIDS
	}),
	collections: {
		event: {
			collection: 'community.lexicon.calendar.event',
			queryable: {
				mode: {},
				name: {},
				status: {},
				description: {},
				'preferences.showInDiscovery': {},
				startsAt: { type: 'range' },
				endsAt: { type: 'range' },
				createdAt: { type: 'range' }
			},
			searchable: ['mode', 'name', 'status', 'description'],
			relations: {
				rsvps: {
					collection: 'rsvp',
					groupBy: 'status',
					groups: {
						going: 'community.lexicon.calendar.rsvp#going',
						interested: 'community.lexicon.calendar.rsvp#interested',
						notgoing: 'community.lexicon.calendar.rsvp#notgoing'
					}
				}
			},
			pipelineQueries: {
				// Endpoint: rsvp.atmo.event.listDiscoverable
				// Same shape as listRecords, but filters out unlisted and child events, and
				// copies of an event that another record is listed for (event-duplicates.ts).
				// Not on "Popular" (an RSVP minimum): copies with RSVPs are rare, and the
				// check would cost every upcoming event the list walks a lookup.
				listDiscoverable: async (db, params) => {
					const minimum = POPULAR_FILTER.rsvpsGoingCountMin;
					if (params.get('rsvpsGoingCountMin') === String(minimum)) {
						// D1 can miss the partial index with Contrail's bound minimum alone.
						// Repeat its predicate using only the server constant, never request text.
						return {
							conditions: [
								`r.count_rsvp_going >= ${minimum}`,
								DISCOVERABLE_CONDITION,
								TOP_LEVEL_CONDITION
							]
						};
					}
					if (params.has('rsvpsCountMin')) {
						return { conditions: [DISCOVERABLE_CONDITION, TOP_LEVEL_CONDITION] };
					}
					await ensureEventDedupSchema(db);
					return {
						conditions: [DISCOVERABLE_CONDITION, TOP_LEVEL_CONDITION, notDuplicateSql('r')]
					};
				},
				// Snapshot pages pass at most 60 candidate URIs. Existing primary keys
				// narrow the live address/visibility check to those records, not the
				// upcoming corpus. The no-URI form remains for older API consumers.
				listDiscoverableInCity: async (db, params) => {
					const source = await cityConditions(
						db,
						{
							city: params.get('city') ?? '',
							country: params.get('country') ?? '',
							region: params.get('region') ?? ''
						},
						params.get('snapshot') ?? undefined
					);
					await ensureEventDedupSchema(db);
					// The snapshot already leaves copies out; one that became a copy since is a
					// hole the page refills.
					source.conditions.push(TOP_LEVEL_CONDITION, notDuplicateSql('r'));
					if (params.has('uris')) {
						const uris = params
							.getAll('uris')
							.flatMap((value) => value.split(','))
							.filter(Boolean)
							.slice(0, MAX_CITY_HYDRATION_URIS);
						if (!uris.length) return { conditions: ['0 = 1'] };
						source.conditions.unshift(`r.uri IN (${uris.map(() => '?').join(', ')})`);
						source.params.unshift(...uris);
					}
					return source;
				},
				// Endpoint: rsvp.atmo.event.listTalks?parentUri=at://…
				// Returns the talk events belonging to a conference, i.e. those
				// whose additionalData.parentEvent.uri matches `parentUri`. Composes
				// with the standard listRecords params (actor, sort, limit, …), so
				// pass actor=<organizer did> to scope to the organizer's own talks.
				// json_extract runs at query time, so this needs no reindex; an
				// empty/missing parentUri matches nothing (safe default).
				listTalks: async (_db, params) => {
					const { condition, params: values } = parentEventSql(
						'r.record',
						params.get('parentUri') ?? ''
					);
					return { conditions: [condition], params: values };
				},
				// Endpoint: rsvp.atmo.event.listAuthored
				// Same shape as listRecords, but excludes conference talks (events
				// that belong to a parent conference via additionalData.parentEvent),
				// so a conference's talks don't flood the host's profile/listings —
				// the conference event itself still appears. Filtered in SQL so
				// pagination/cursors stay correct.
				listAuthored: async () => ({
					conditions: [TOP_LEVEL_CONDITION]
				})
			}
		},
		rsvp: {
			collection: 'community.lexicon.calendar.rsvp',
			queryable: {
				status: {},
				'subject.uri': {},
				createdAt: { type: 'range' }
			},
			references: {
				event: {
					collection: 'event',
					field: 'subject.uri'
				}
			}
		},
		// A group's declaration marks its DID as a group; groups browse lists them. Served only
		// while groups are on: see servedConfig.
		declaration: {
			collection: DECLARATION_COLLECTION,
			pipelineQueries: {
				// Endpoint: rsvp.atmo.declaration.listDeclared. Same shape as listRecords, but only
				// the declaration at rkey `self`, the one a group publishes, so an account counts once
				// however many records it writes. `server` lists one server's groups, `q` searches.
				listDeclared: async (db, params) => {
					// Loaded when asked: the group code reads the index through this config.
					const { homeFor } = await import('./groups/server/group');
					const { directoryEnabled } = await import('./groups/server/enabled');
					const term = searchTerm(params.get('q'));
					const home = await homeFor(params.get('server'));
					if (!term || !directoryEnabled()) return declaredSource(db, params, home);
					// The groups page's own search of Contrail's public directory.
					const { directoryMatches } = await import('./groups/server/directory');
					return declaredSource(db, params, home, await directoryMatches(db, term));
				}
			}
		}
	}
};

/** What the Worker serves. Groups' declarations only while groups are on, so with them off a
 *  deployment has the same tables as one without groups, subscribes to nothing more, and answers
 *  rsvp.atmo.declaration.* as an unknown method. Turning groups on adds the table at the next start,
 *  and indexes declarations written from then on; `contrail backfill --only records`, run with the same
 *  GROUPS or GROUP_HOST_URL in its shell, catches up older ones. Turning them off again leaves the table unread,
 *  with the groups' own table and index (./groups/server/declared.ts).
 *  Lexicon generation reads `config`, which always has them. */
export function servedConfig(groups: boolean): ContrailConfig {
	if (groups) return config;
	const collections = Object.fromEntries(
		Object.entries(config.collections).filter(([name]) => name !== 'declaration')
	);
	return { ...config, collections };
}
