import type { RsvpStatus } from './ids';

export function guestResponsesEnabled() {
	return import.meta.env.VITE_GUEST_RESPONSES === '1';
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
