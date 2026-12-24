// The test authority binds each credential to the requested key and exact Space.
// Contrail checks the claims. The fake host accepts the placeholder signature.
export function testCredential(body: unknown) {
	const { space, credentialKey } = JSON.parse(String(body));
	const iat = Math.floor(Date.now() / 1000);
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
	return [
		encode({ typ: 'atproto-space-credential+jwt', kid: '#atproto' }),
		encode({
			iss: space.split('/')[1],
			sub: space,
			cnf: { kid: credentialKey },
			iat,
			exp: iat + 300,
			jti: crypto.randomUUID()
		}),
		'test'
	].join('.');
}
