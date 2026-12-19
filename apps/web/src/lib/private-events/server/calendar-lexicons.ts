import eventLexicon from '../../../../lexicons/pulled/community/lexicon/calendar/event.json';
import rsvpLexicon from '../../../../lexicons/pulled/community/lexicon/calendar/rsvp.json';
import addressLexicon from '../../../../lexicons/pulled/community/lexicon/location/address.json';
import fsqLexicon from '../../../../lexicons/pulled/community/lexicon/location/fsq.json';
import geoLexicon from '../../../../lexicons/pulled/community/lexicon/location/geo.json';
import hthreeLexicon from '../../../../lexicons/pulled/community/lexicon/location/hthree.json';

/** The RSVP's subject. Not in lexicons/pulled, which only has what atmo's own codegen needs. */
const strongRefLexicon = {
	lexicon: 1,
	id: 'com.atproto.repo.strongRef',
	defs: {
		main: {
			type: 'object',
			required: ['uri', 'cid'],
			properties: {
				uri: { type: 'string', format: 'at-uri' },
				cid: { type: 'string', format: 'cid' }
			}
		}
	}
};

export const calendarLexicons = [
	eventLexicon,
	rsvpLexicon,
	addressLexicon,
	fsqLexicon,
	geoLexicon,
	hthreeLexicon,
	strongRefLexicon
];
