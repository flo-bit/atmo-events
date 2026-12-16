// Who the page's tests are signed in as, read as `user` is: a change is seen, as a sign-in in
// another tab is once the page reloads.
export const signedIn = $state({
	isLoggedIn: true,
	did: '',
	profile: { handle: '' } as { handle: string; displayName?: string; avatar?: string }
});
