// The check @atmo-dev/contrail-spaces runs on each private record before it projects it, built as
// the package builds it (its src/validation.ts: @atproto/lex-document and @atproto/lex-schema,
// strict). The package does not export it, and its libraries are the package's own dependencies,
// not atmo's, so they are loaded from where the package has them. For tests only: it says whether
// what atmo's `prepareRecord` hook returns would be kept, or left out whole.
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageDir = realpathSync(
	fileURLToPath(new URL('../../../../../node_modules/@atmo-dev/contrail-spaces', import.meta.url))
);
const fromPackage = createRequire(join(packageDir, 'package.json'));
const load = (name: string) =>
	import(/* @vite-ignore */ pathToFileURL(fromPackage.resolve(name)).href);

type Schema = { safeValidate(value: unknown): { success: boolean } };

/** Whether the package would keep `record` of `collection`, given the lexicons atmo gives it. */
export async function packageValidator(
	lexicons: readonly object[],
	collection: string
): Promise<(record: Record<string, unknown>) => boolean> {
	const { LexiconIterableIndexer, LexiconSchemaBuilder, lexiconDocumentSchema } =
		await load('@atproto/lex-document');
	const { jsonToLex } = await load('@atproto/lex-json');
	const indexer = new LexiconIterableIndexer(
		lexicons.map((document) => lexiconDocumentSchema.parse(document))
	);
	const builder = new LexiconSchemaBuilder(indexer);
	const build = builder.buildFullRef;
	builder.buildFullRef = (ref: string) => build(ref.includes('#') ? ref : `${ref}#main`);
	let schema: Schema;
	try {
		schema = await builder.buildFullRef(`${collection}#main`);
		await builder.done();
	} finally {
		await indexer[Symbol.asyncDispose]();
	}
	return (record) => schema.safeValidate(jsonToLex(record)).success;
}
