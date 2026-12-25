import { NIX_CACHE, NIX_CACHE_KEY } from "../src/root";

/** A root flake.nix that substitutes from Kixel Quest's cache, as a repository with quest.toml needs. */
export const CACHED_FLAKE = `{\n  nixConfig = {\n    extra-substituters = [ "${NIX_CACHE}" ];\n    extra-trusted-public-keys = [ "${NIX_CACHE_KEY}" ];\n  };\n  outputs = _: { };\n}\n`;
