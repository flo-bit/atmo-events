// Private events are still behind a deployment flag and a per-person beta setting. Everything the
// e2e run does to get past them is here, so this file can go once they are removed: drop the
// import in setup.ts and the call in private-events.e2e.ts.
import { createRecord, type Person } from './network';

/** Added to atmo's dev server environment (src/lib/private-events/server/enabled.ts). */
export const PRIVATE_EVENTS_ENV = { PRIVATE_EVENTS: 'true' };

/** Turns the beta on for someone, as Settings does: a record in their own repo. */
export async function turnOnPrivateEventsBeta(who: Person) {
	await createRecord(
		who,
		'rsvp.atmo.actor.privateEventsBeta',
		{ privateEvents: true, updatedAt: new Date().toISOString() },
		'self'
	);
}
