import { parseMatte, type Matte } from "../../../shared/effects/matte";
import { createAssetStore } from "./assetStore";

/// Mattes stay deflated in memory; a filter inflates the frame it draws.
export const matteStore = createAssetStore<Uint8Array, Matte>(parseMatte);
