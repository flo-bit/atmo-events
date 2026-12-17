import { command, getRequestEvent } from '$app/server';
import { dev } from '$app/env';
import { error } from '@sveltejs/kit';
import { destination } from './destination.server';
import { deliver } from './deliver.server';
import * as v from 'valibot';
import { REPORT_REASON_TYPES } from '@atmo-dev/contrail/moderation';
import {
	submitForSession,
	listForSession,
	resolveForSession,
	hideForSession,
	undoForSession
} from './operations';

const bounded = (max: number) => v.pipe(v.string(), v.maxLength(max));
const subject = v.variant('$type', [
	v.object({ $type: v.literal('com.atproto.admin.defs#repoRef'), did: bounded(2048) }),
	v.object({
		$type: v.literal('com.atproto.repo.strongRef'),
		uri: bounded(4096),
		cid: bounded(256)
	})
]);
// SvelteKit marks remote responses private, no-store. setHeaders() is forbidden
// inside remote functions; use the request only to read the authenticated locals.
export const submitReport = command(
	v.object({
		subject,
		reasonType: v.picklist(REPORT_REASON_TYPES),
		reason: v.optional(bounded(20_000))
	}),
	(input) => {
		if (destination()) error(503, 'Reporting has changed. Reload this page.');
		return submitForSession(getRequestEvent().locals, input);
	}
);

const PRODUCTION_REPORT_GROUP = 'did:plc:yk5bfk7xzezvcoyfr36wv2r3';

export const sendGroupReport = command(
	v.object({
		viewer: bounded(2048),
		version: bounded(4096),
		subject,
		reasonType: v.picklist(REPORT_REASON_TYPES),
		reason: v.optional(bounded(2000))
	}),
	(input) => {
		const event = getRequestEvent();
		const target = destination();
		// Wrangler's production vars can also be present in local previews. Never send a
		// development or preview submission to the live team or service, even with a valid grant.
		if (
			target &&
			target !== 'invalid' &&
			(target.group === PRODUCTION_REPORT_GROUP ||
				(target.mode === 'service' && target.origin === 'https://mod.atmo.works')) &&
			(dev || event.url.origin !== 'https://atmo.rsvp')
		)
			return 'unavailable' as const;
		return deliver(event.locals, input);
	}
);

// A command rather than a query: no shared query cache contains private reports.
export const loadReports = command(
	v.object({
		status: v.optional(v.picklist(['open', 'resolved'])),
		limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100))),
		cursor: v.optional(bounded(1024))
	}),
	(input) => listForSession(getRequestEvent().locals, input)
);
export const resolveReport = command(
	v.object({
		id: v.pipe(v.number(), v.integer(), v.minValue(0)),
		resolution: v.optional(bounded(4000)),
		actionUri: v.optional(bounded(4096))
	}),
	(input) => resolveForSession(getRequestEvent().locals, input)
);
export const hideSubject = command(
	v.object({ id: v.pipe(v.number(), v.integer(), v.minValue(0)) }),
	(input) => hideForSession(getRequestEvent().locals, input)
);
export const undoAction = command(v.object({ uri: bounded(4096) }), (input) =>
	undoForSession(getRequestEvent().locals, input.uri)
);
