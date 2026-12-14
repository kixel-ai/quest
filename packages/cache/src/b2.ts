import { AwsClient } from "aws4fetch";

/** B2's S3 endpoint and region for the account's `us-east-005` buckets. */
export const ENDPOINT = "https://s3.us-east-005.backblazeb2.com";
export const REGION = "us-east-005";

/** A client signing with one application key. */
export const client = (accessKeyId: string, secretAccessKey: string) =>
	new AwsClient({ accessKeyId, secretAccessKey, service: "s3", region: REGION, retries: 0 });
