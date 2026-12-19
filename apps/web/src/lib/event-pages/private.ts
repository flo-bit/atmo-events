import { isCid, isRecordKey } from '@atcute/lexicons/syntax';
import { accentColors, type FlatEventRecord } from '@atmo-dev/kit/events-data';
import { invitationCover } from '../private-events/pictures';
import { EVENT_COLLECTION, eventSpace, eventUri, singleEvent } from '../private-events/ids';
import { privateCreatorAllowed } from './creators';
import { acceptsAnswers, eventPage } from './page';

// Called only after a live member read or successful invitation verification. Rebuild
// every nested object; only the selected cover, never other media or the viewer's identity.
export function privatePresentation(event: FlatEventRecord, host: string, key: string) {
	const selection = eventPage(event, host);
	const details = privateDetails(event, host, key);
	return selection && details ? { ...details, selection } : null;
}

// A design preview may precede the first pin, but never bypass event validation.
export function privateDetails(event: FlatEventRecord, host: string, key: string) {
	if (!privateCreatorAllowed(host) || !isRecordKey(key)) return null;
	const address = singleEvent(host, key);
	const { uri, cid } = event;
	if (
		event.did !== host ||
		event.rkey !== key ||
		uri !== eventUri(address) ||
		!cid ||
		!isCid(cid) ||
		!cid.startsWith('bafyrei') ||
		event.$type !== EVENT_COLLECTION ||
		typeof event.name !== 'string' ||
		!event.name.trim() ||
		typeof event.startsAt !== 'string'
	)
		return null;
	return {
		did: host,
		key,
		event: { uri, cid },
		space: eventSpace(address),
		value: presentationText(event)
	};
}

export function presentationText(
	event: Pick<FlatEventRecord, 'name' | 'startsAt' | 'locations' | 'endsAt'> & {
		media?: unknown;
		theme?: unknown;
	}
) {
	const text = (value: object, fields: string[]) =>
		Object.fromEntries(
			fields.flatMap((field) => {
				const entry = Reflect.get(value, field);
				return typeof entry === 'string' ? [[field, entry]] : [];
			})
		);
	const place = event.locations?.[0];
	// Only the copied role and blob. The generated default and its marker never reach a template.
	const cover = invitationCover(event.media);
	const accentColor = accentColors.find(
		(label) => label === (event.theme as { accentColor?: unknown } | null)?.accentColor
	);
	return {
		$type: EVENT_COLLECTION,
		name: event.name,
		startsAt: event.startsAt,
		...(cover && { media: [cover] }),
		...(accentColor && { theme: { accentColor } }),
		...text(event, ['description', 'endsAt', 'timezone', 'mode', 'status']),
		...(place &&
			typeof place === 'object' && {
				locations: [text(place, ['name', 'street', 'locality', 'region', 'country'])]
			}),
		...((!acceptsAnswers(event) || (event.endsAt && Date.parse(event.endsAt) < Date.now())) && {
			rsvpExpected: false
		})
	};
}

export type PrivatePresentation = NonNullable<ReturnType<typeof privatePresentation>>;
