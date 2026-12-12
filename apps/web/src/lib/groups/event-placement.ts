// Who can see a group's event. A members-only event is written into the group's calendar space and
// a public one into its repo, so the answer is where the event goes, never a field on it. Values
// only, so the pages can import them.

export const EVENT_PLACEMENTS = ['everyone', 'members'] as const;
export type EventPlacement = (typeof EVENT_PLACEMENTS)[number];
