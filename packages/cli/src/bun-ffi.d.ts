// The slice of `bun:ffi` the CLI uses: bun-types' own declarations pull in Bun's globals, which clash with Node's.
declare module "bun:ffi" {
	type Pointer = number & { __pointer__: null };
	export enum FFIType {
		i32 = 5,
		u32 = 6,
		u64 = 8,
		ptr = 12,
	}
	export function dlopen<Symbols extends Record<string, { args: FFIType[]; returns: FFIType }>>(
		path: string,
		symbols: Symbols,
	): { symbols: { [name in keyof Symbols]: (...args: (number | Pointer)[]) => number }; close(): void };
	export function ptr(view: ArrayBufferView, byteOffset?: number): Pointer;
	export namespace read {
		function i32(pointer: number, byteOffset?: number): number;
		function ptr(pointer: Pointer, byteOffset?: number): Pointer;
	}
	export class CString extends String {
		constructor(pointer: Pointer);
	}
}
