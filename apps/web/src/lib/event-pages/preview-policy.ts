import type { TileAtproto } from '@atmo-dev/kit/tiles';
import type { presentationText } from './private';
import { coverPolicy } from './cover';
import { EVENT_COLLECTION, eventSpace, eventUri, singleEvent } from '../private-events/ids';
import { invitationValue } from '../private-events/pictures';

export type PreviewDetails = {
	uri: string;
	space?: string;
	value: ReturnType<typeof presentationText>;
};

// Read-only context, not a signed-out RSVP session. In particular there is no
// sign-in callback, account, guest state, answer slot or permission request.
export function previewPolicy(
	did: string,
	rkey: string,
	cid: string,
	privateEvent: boolean,
	details: PreviewDetails
): TileAtproto | null {
	const { uri, value, space } = details;
	const address = singleEvent(did, rkey);
	if (
		privateEvent
			? space !== eventSpace(address) || uri !== eventUri(address)
			: space !== undefined || uri !== `at://${did}/${EVENT_COLLECTION}/${rkey}`
	)
		return null;
	return {
		network: 'standard',
		access: 'context',
		...coverPolicy(did, { uri, cid }, value, privateEvent ? 'member' : 'public'),
		...(privateEvent && { trustedEventAuthor: did }),
		params: { record: uri, cid, value: invitationValue(value), ...(privateEvent && { space }) }
	};
}
