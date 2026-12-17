import type { LegalDraftConfig, LegalFooterLinks } from '@atmo-dev/kit/legal';

/** Authoring input only. Routes render the checked-in documents.json snapshot,
 * never freshly generated text. No package upgrade silently changes the policy. */
export const legalDraftConfig: LegalDraftConfig = {
	app: {
		name: 'atmo.rsvp',
		url: 'https://atmo.rsvp',
		description: 'an app for discovering, publishing, and responding to events on the AT Protocol'
	},
	operator: {
		name: 'Florian Killius',
		address: [],
		email: 'reports@atmo.social'
	},
	privacy: [
		{
			id: 'authentication',
			title: 'Signing in',
			paragraphs: [
				'We use AT Protocol OAuth and store your account identifier and session tokens to keep you signed in. We do not receive your password during sign-in. You choose whether to allow optional Bluesky posting.'
			]
		},
		{
			id: 'public-records',
			title: 'Public data',
			paragraphs: [
				'We index public events, RSVPs, profiles, and moderation records to display and find events. We also cache previews and share images. Events and RSVPs are public, not private invitations.',
				'Changes and deletions are reflected as the index updates; this may not be immediate. Other services can retain their own copies.'
			]
		},
		{
			id: 'reports',
			title: 'Reports and moderation',
			paragraphs: [
				'Reports to @moderation.atmo.foundation include your account identifier, the event or account you report, the reason and any details you provide. The group handles reports from multiple apps. If the form says your account provider saves the report, atmo.rsvp creates a private record in your account. Your provider notifies the group host in the background. Submission confirms storage, not delivery. Older forms send reports through mod.atmo.works to the group’s private inbox.',
				'Reports are private, not anonymous or end-to-end encrypted. Moderators, atmo.rsvp, the group host (gh1.host.atmo.garden) and the operator storing the report (your account provider or the reporting service) may have access. If your provider stores the report, edits and deletions can reach moderators after a delay. They do not erase notes or decisions. Email goes separately to reports@atmo.social and includes your email address and anything you send.',
				'A moderation decision can publicly identify an event or account and affect other apps that trust the same group. The public action does not include your private report, reporter identity or case notes.'
			]
		},
		{
			id: 'external-services',
			title: 'Hosting and external services',
			paragraphs: [
				'Cloudflare hosts the app and stores its data. Hosting can process request metadata, such as IP addresses, for delivery and security.',
				'We use Cloudflare’s approximate IP-based location to suggest cities with events; it may not reflect your actual location.',
				'Maps, images, and embedded media can connect to external providers, which may receive your IP address. Address searches go to a geocoding provider; event imports fetch their source page.',
				'Account suggestions shown as you type a handle come from typeahead.cove.town, which receives what you type and your IP address.',
				'Opening an event starter pack can create or update a public Bluesky list through our service bot.'
			]
		},
		{
			id: 'device-storage',
			title: 'Cookies and browser storage',
			paragraphs: [
				'We use cookies to keep you signed in and browser storage to remember your theme and recent accounts. When you request reporting access, we store a temporary marker in this tab to reopen the right form on return. It does not contain your report text.'
			]
		}
	],
	moderation: [
		{
			id: 'guidelines',
			title: 'Community guidelines',
			items: [
				'Do not publish illegal content or violate copyright, privacy, or other rights.',
				'Do not harass, threaten, impersonate deceptively, or promote violence.',
				'Do not use events for scams, spam, phishing, or malicious software.'
			]
		},
		{
			id: 'reporting',
			title: 'How to report',
			paragraphs: [
				'Use Report on an event or profile to submit a private report to @moderation.atmo.foundation. Reporting permission is optional. It lets atmo.rsvp create private reports for that group through your account provider or send them through the reporting service. Continuing to your account provider requests permission without sending a report. Choose Send report to submit.',
				'You can also email us the link and your reason without signing in. Check the message before sending: the email link may include details you typed in the form.',
				'For illegal content, explain why you believe it is illegal. Do not attach or redistribute illegal imagery.'
			],
			links: [{ label: 'reports@atmo.social', href: 'mailto:reports@atmo.social' }]
		},
		{
			id: 'actions',
			title: 'Restrictions in this app',
			paragraphs: [
				'A report does not automatically hide anything. We apply public moderation decisions from @atmo.rsvp and @moderation.atmo.foundation. A decision can hide an event or account here and in other apps that follow the same moderator. It does not delete content from the account provider.',
				'If you think a restriction is wrong, email us with the content link and your explanation.'
			]
		}
	]
};

/** Every footer item can be omitted or set to false independently. */
export const legalFooterLinks: LegalFooterLinks = {
	terms: '/terms',
	privacy: '/privacy',
	imprint: '/imprint',
	moderation: false,
	report: 'mailto:reports@atmo.social',
	source: { label: 'Source', href: 'https://github.com/flo-bit/atmo-events' }
};

export const legalReviewNeeded = [
	'Confirm operator identity, full postal address, and applicable jurisdiction.',
	'Confirm contact channels, supported languages, and actual moderation/appeal/notice procedures.',
	'Review legal bases, processors, recipients, transfer locations and safeguards.',
	'Confirm retention and deletion for sessions, indexed data, caches/backups, logs, reports and email.',
	'Inventory browser storage and third-party media/map providers; verify any required consent/load choices.',
	'Review terms, audience/age rules, statutory obligations, and any acceptance or change-notice flow.',
	'Obtain review of the resulting documents, set each app-owned revision date, and mark documents published only after approval.'
] as const;
