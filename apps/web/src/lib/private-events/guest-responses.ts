import type { RsvpStatus } from './ids.ts';

export function guestResponsesEnabled() {
	// Vite imports login settings before it supplies import.meta.env.
	return import.meta.env?.VITE_GUEST_RESPONSES === '1';
}

export function privateInvitationHost(did: string | null | undefined) {
	return !!did && did === import.meta.env.VITE_PRIVATE_INVITATION_HOST;
}

export function guestResponsesAllowed(host: string | null | undefined) {
	return guestResponsesEnabled() && privateInvitationHost(host);
}

export function externalRsvpOnly(event: { additionalData?: unknown }) {
	const data = event.additionalData as { externalSource?: { rsvpMode?: unknown } } | undefined;
	return data?.externalSource?.rsvpMode === 'external_only';
}

export interface GuestReply {
	name: string;
	status: RsvpStatus;
}

export interface GuestOffer {
	cid: string;
	hasReceipt: boolean;
}

export type GuestAction = { action: 'read' | 'cancel' } | ({ action: 'save' } & GuestReply);

export interface HostReplies {
	enabled: boolean;
	granted: boolean;
	replies: (GuestReply & { key: string })[];
}
