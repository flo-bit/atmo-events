import type {} from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';
import type {} from '@atcute/lexicons/ambient';
import * as ComAtprotoRepoStrongRef from "@atcute/atproto/types/repo/strongRef";

const _mainSchema = /*#__PURE__*/ v.record(
	/*#__PURE__*/ v.string(),
	/*#__PURE__*/ v.object(
		{
			"$type": /*#__PURE__*/ v.literal("rsvp.atmo.guestResponse"),
			"createdAt": /*#__PURE__*/ v.datetimeString(),
			/**
			 * @minLength 1
			 * @maxLength 240
			 * @maxGraphemes 80
			 */
			"name": /*#__PURE__*/ v.constrain(
				/*#__PURE__*/ v.string(),
				[
					/*#__PURE__*/ v.stringLength(1, 240),
					/*#__PURE__*/ v.stringGraphemes(0, 80)
				]
			),
			"status": /*#__PURE__*/ v.literalEnum(["going", "interested", "notgoing"]),
			get "subject"() {
				return ComAtprotoRepoStrongRef.mainSchema
			},
		}
	)
);
type main$schematype = typeof _mainSchema;

export interface mainSchema extends main$schematype {}
export const mainSchema = _mainSchema as mainSchema;

export interface Main extends v.InferInput<typeof mainSchema> {}
declare module '@atcute/lexicons/ambient' {
	interface Records {
		"rsvp.atmo.guestResponse": mainSchema;
	}
}
