// A group's fields as people type them. Values only, so the forms can import them.

/** A request to join's message. The spec's bound is 2000 graphemes, which 2000 characters never
 *  pass; @atmo-dev/groups checks the graphemes again when the request is sent. */
export const JOIN_MESSAGE_MAX = 2000;
