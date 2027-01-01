import type { AwsClient } from "aws4fetch";
import type { NixCache } from "../policy";
import { client, endpoint } from "../r2";

export type BucketKeys<Prefix extends string> = Record<
	"NIX_R2_ENDPOINT" | `${Prefix}_${"READ" | "WRITE"}_KEY${"" | "_ID"}`,
	string
>;

/** A storage destination with bucket-scoped credentials and its Nix signing key. */
export interface Bucket {
	kind: NixCache;
	endpoint: string;
	name: string;
	reader: AwsClient;
	writer: AwsClient;
	signingKey: string;
}

export type PublicBuckets = readonly [release: Bucket, ci: Bucket];

/** Resolves a Nix bucket from its deployment's Wrangler secret bindings. */
export function bucket<Prefix extends string>(
	env: BucketKeys<Prefix>,
	prefix: Prefix,
	kind: NixCache,
	name: string,
	signingKey: string,
): Bucket {
	return {
		kind,
		name,
		endpoint: endpoint(env.NIX_R2_ENDPOINT),
		reader: client(env[`${prefix}_READ_KEY_ID`], env[`${prefix}_READ_KEY`]),
		writer: client(env[`${prefix}_WRITE_KEY_ID`], env[`${prefix}_WRITE_KEY`]),
		signingKey,
	};
}

export const objectUrl = (bucket: Bucket, key: string) => `${bucket.endpoint}/${bucket.name}/${key}`;
