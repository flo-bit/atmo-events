import type { RsvpStatus } from './ids.ts';

export function guestResponsesEnabled() {
	// The Vite config also imports login settings before Vite supplies import.meta.env.
	return import.meta.env?.VITE_GUEST_RESPONSES === '1';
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
