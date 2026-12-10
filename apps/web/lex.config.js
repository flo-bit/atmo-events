import { defineLexiconConfig } from '@atcute/lex-cli';

export default defineLexiconConfig({
	generate: {
		files: [
			'lexicons/custom/**/*.json',
			'lexicons/pulled/community/**/*.json',
			'lexicons/pulled/org/**/*.json',
			'lexicons/generated/**/*.json'
		],
		outdir: 'src/lexicon-types/',
		imports: ['@atcute/atproto', '@atcute/bluesky'],
		clean: true
	},
	pull: {
		outdir: 'lexicons/pulled/',
		sources: [
			{
				type: 'atproto',
				mode: 'nsids',
				nsids: [
					'app.bsky.actor.profile',
					'community.lexicon.calendar.event',
					'community.lexicon.calendar.rsvp',
					'community.lexicon.location.address',
					'community.lexicon.location.fsq',
					'community.lexicon.location.geo',
					'community.lexicon.location.hthree',
					'org.atgrp.declaration'
				]
			}
		]
	}
});
