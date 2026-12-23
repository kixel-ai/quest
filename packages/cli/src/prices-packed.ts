import { packCatalog } from "./prices-pack" with { type: "macro" };

/** The models.dev catalog this build carries. Compressed, since 2.5 MB of source adds 17 ms to every `quest` start. */
export const packed = packCatalog();
