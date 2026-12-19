// Actions artifacts as `actions/upload-artifact` writes them: zip archives read strictly and bounded, since an artifact
// is hostile input. Pure, so it runs in Workers as well as Bun.

/** An artifact that cannot be read however often it is fetched. */
export class Unreadable extends Error {}

/** A zip archive's files, listed from its central directory without inflating any. */
export interface Archive {
	/** Every file's path, in the archive's order. */
	names: string[];
	/**
	 * The file at `name`, deflated or stored, inflated to at most `limit` bytes: a file whose declared size exceeds it is
	 * refused before inflating, and one that inflates past its declared size is cut off.
	 */
	read(name: string, limit: number): Promise<Uint8Array>;
}

/**
 * A zip archive as `actions/upload-artifact` writes one: its sizes in the central directory, as each local header
 * defers them to a data descriptor. Refuses ZIP64, encryption, two files of one path, and a directory it cannot read.
 */
export function unzip(zip: Uint8Array<ArrayBuffer>): Archive {
	const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
	const u16 = (at: number) => (at + 2 <= zip.length ? view.getUint16(at, true) : fail("truncated"));
	const u32 = (at: number) => (at + 4 <= zip.length ? view.getUint32(at, true) : fail("truncated"));
	const fail = (why: string): never => {
		throw new Unreadable(`not a zip archive: ${why}`);
	};
	// The end of central directory record, before a comment of at most 65535 bytes.
	let end = -1;
	for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--)
		if (u32(at) === 0x06054b50) {
			end = at;
			break;
		}
	if (end < 0) fail("no end of central directory");
	const entries = u16(end + 10);
	const size = u32(end + 12);
	const offset = u32(end + 16);
	if (u16(end + 4) !== 0 || u16(end + 6) !== 0 || u16(end + 8) !== entries) fail("spans disks");
	if (entries === 0xffff || size === 0xffffffff || offset === 0xffffffff) fail("ZIP64");
	if (offset + size > end) fail("central directory overlaps its end");
	const files = new Map<string, { flags: number; method: number; compressed: number; size: number; local: number }>();
	const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
	for (let at = offset, i = 0; i < entries; i++) {
		if (at + 46 > offset + size || u32(at) !== 0x02014b50) fail("bad central directory");
		const nameLength = u16(at + 28);
		const next = at + 46 + nameLength + u16(at + 30) + u16(at + 32);
		if (next > offset + size) fail("bad central directory");
		const name = decoder.decode(zip.subarray(at + 46, at + 46 + nameLength));
		if (files.has(name)) fail(`two files named ${name}`);
		files.set(name, {
			flags: u16(at + 8),
			method: u16(at + 10),
			compressed: u32(at + 20),
			size: u32(at + 24),
			local: u32(at + 42),
		});
		at = next;
	}
	return { names: [...files.keys()], read };

	async function read(name: string, limit: number): Promise<Uint8Array> {
		const found = files.get(name) ?? fail(`no file named ${name}`);
		if (found.flags & 1) fail(`${name} is encrypted`);
		if (found.size > limit)
			throw new Unreadable(
				`${name} is ${found.size} bytes inflated, over the ${limit} inflated bytes left to read`,
			);
		if (found.compressed === 0xffffffff || found.size === 0xffffffff) fail("ZIP64");
		if (u32(found.local) !== 0x04034b50) fail("bad local header");
		const start = found.local + 30 + u16(found.local + 26) + u16(found.local + 28);
		if (start + found.compressed > offset) fail("file data overlaps the central directory");
		const data = zip.subarray(start, start + found.compressed);
		if (found.method === 0) {
			if (found.compressed !== found.size) fail("stored sizes disagree");
			return data;
		}
		if (found.method !== 8) fail(`compression method ${found.method}`);
		// The declared size bounds what inflating may produce, so a small archive cannot expand without limit.
		const out = new Uint8Array(found.size);
		let length = 0;
		try {
			const reader = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (length + value.length > out.length) {
					await reader.cancel();
					fail(`${name} inflates past its declared size`);
				}
				out.set(value, length);
				length += value.length;
			}
		} catch (err) {
			if (err instanceof Unreadable) throw err;
			fail(`${name} does not inflate: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (length !== out.length) fail(`${name} inflates short of its declared size`);
		return out;
	}
}
