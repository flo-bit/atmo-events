// What a space read throws when the reader is not let in (`isSpaceAccessDenied`): the space's
// authority would not give them a credential, for `reason`.
import { AUTHORIZE_SPACE_SYNC } from '../space-read';
import { GroupsError, type RefusalReason } from '@atmo-dev/groups';

export const notLetIn = (reason: RefusalReason = 'space-not-found') =>
	new GroupsError('refused', `not let in: ${reason}`, { reason, nsid: AUTHORIZE_SPACE_SYNC });
