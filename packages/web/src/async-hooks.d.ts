// The part of workerd's `node:async_hooks` the Worker uses, under the `nodejs_als` flag, without all of @types/node.
declare module "node:async_hooks" {
	/** A value each async operation started inside `run` reads back with `getStore`. */
	export class AsyncLocalStorage<T> {
		run<R>(store: T, callback: () => R): R;
		getStore(): T | undefined;
	}
}
