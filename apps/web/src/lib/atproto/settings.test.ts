import { describe, expect, it } from 'vitest';
import { resolveLoginOptions } from '@atmo-dev/kit';
import { PREFERRED_CLIENT_SCOPE } from '@atmo-dev/kit/social';
import { CONNECTION_SCOPE } from '../meet/connection';
import { HOST_SCOPES } from '../private-events/scopes';
import {
	allowedCollections,
	collections,
	scopes,
	requiredScopes,
	blueskyPostingScope,
	moderationActionScope,
	loginPermissions,
	getLoginPermissions,
	getLoginScopes
} from './settings';

describe('OAuth permissions', () => {
	it('declares optional moderator repository writes but no service RPC permissions', () => {
		expect(scopes).toEqual([
			'atproto',
			'include:community.lexicon.calendar.authFull',
			'blob?accept=image/*',
			'include:app.bsky.authCreatePosts',
			moderationActionScope,
			PREFERRED_CLIENT_SCOPE,
			CONNECTION_SCOPE
		]);
	});
	it('allows writes only to calendar records and Bluesky posts', () => {
		expect(collections).toEqual([
			'community.lexicon.calendar.event',
			'community.lexicon.calendar.rsvp'
		]);
		expect(allowedCollections).toEqual([...collections, 'app.bsky.feed.post']);
	});
});

describe('permission selection', () => {
	it('includes required meeting permission in the first grant when logging in from Meet', () => {
		const context = { meetings: true };
		const permissions = getLoginPermissions(context);
		const options = resolveLoginOptions(permissions, {
			meetings: false,
			'private-events': false,
			bluesky: false
		});
		expect(options.permissionIds).toEqual(['calendar', 'meetings']);
		expect(options.scopes).toContain(CONNECTION_SCOPE);
		expect(getLoginScopes(options.scopes, context)).toEqual([...requiredScopes, CONNECTION_SCOPE]);
		expect(permissions.find((p) => p.id === 'meetings')).toMatchObject({ required: true });
	});
	it('keeps normal login permissions unchanged and tool grants scoped to their context', () => {
		expect(getLoginPermissions()).toEqual(loginPermissions);
		expect(getLoginPermissions({ meetings: false })).toEqual(loginPermissions);
		expect(getLoginScopes([CONNECTION_SCOPE])).toEqual(requiredScopes);
		expect(getLoginScopes([CONNECTION_SCOPE, blueskyPostingScope], { meetings: true })).toEqual([
			...requiredScopes,
			blueskyPostingScope,
			CONNECTION_SCOPE
		]);
	});
	it('does not request meeting access in ordinary login/signup', () => {
		expect(scopes).toContain(CONNECTION_SCOPE);
		expect(requiredScopes).not.toContain(CONNECTION_SCOPE);
		expect(getLoginScopes([CONNECTION_SCOPE])).not.toContain(CONNECTION_SCOPE);
	});
	it('declares client-selection access but never requests it at login or signup', () => {
		expect(scopes).toContain(PREFERRED_CLIENT_SCOPE);
		expect(requiredScopes).not.toContain(PREFERRED_CLIENT_SCOPE);
		expect(resolveLoginOptions(loginPermissions, {}).scopes).not.toContain(PREFERRED_CLIENT_SCOPE);
		expect(getLoginScopes([PREFERRED_CLIENT_SCOPE])).not.toContain(PREFERRED_CLIENT_SCOPE);
	});
	it('requires calendar access and selects private events and Bluesky posts by default', () => {
		const options = resolveLoginOptions(loginPermissions, {});
		expect(loginPermissions.map((p) => p.label)).toEqual([
			'Events and RSVPs',
			'Private events',
			'Bluesky posts'
		]);
		expect(options.permissionIds).toEqual(['calendar', 'private-events', 'bluesky']);
		expect(options.scopes).toEqual([...requiredScopes, ...HOST_SCOPES, blueskyPostingScope]);
		expect(getLoginScopes(options.scopes)).toEqual(options.scopes);
	});
	it('lets the user turn private events off on their own', () => {
		const options = resolveLoginOptions(loginPermissions, { 'private-events': false });
		expect(options.permissionIds).toEqual(['calendar', 'bluesky']);
		expect(getLoginScopes(options.scopes)).toEqual([...requiredScopes, blueskyPostingScope]);
	});
	it('lets the user turn Bluesky posts off on their own', () => {
		const options = resolveLoginOptions(loginPermissions, { bluesky: false });
		expect(options.permissionIds).toEqual(['calendar', 'private-events']);
		expect(getLoginScopes(options.scopes)).toEqual([...requiredScopes, ...HOST_SCOPES]);
	});
	it('cannot deselect calendar access', () => {
		expect(
			resolveLoginOptions(loginPermissions, {
				calendar: false,
				'private-events': false,
				bluesky: false
			}).scopes
		).toEqual(requiredScopes);
		expect(getLoginScopes([])).toEqual(requiredScopes);
	});
	it('does not accept unrelated scopes from a caller', () => {
		expect(getLoginScopes(['transition:generic', 'repo:*'])).toEqual(requiredScopes);
	});
});
