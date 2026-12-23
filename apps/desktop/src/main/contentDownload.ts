// App-managed content in main: the adapter over the Rust downloader
// (native/src/content_download.rs, which owns the transfer, the install and
// their on-disk layout), and the pure plans that fill the speech and vlm
// configs from what is installed.

import type { ContentPayload } from "@weftcut/core";
import type {
  ContentDownloadProgress,
  ContentDownloadResult,
  ContentItem,
  ContentItemStatus,
  ContentPlatformKey,
} from "../shared/content-download";

export interface ContentDeps {
  core: Pick<
    typeof import("@weftcut/core"),
    "ContentDownload" | "contentInstallState" | "contentSweepPartials"
  >;
  downloadsDir: string;
  partialDir: string;
  /**
   * Platform finishing step over the staged payload, after it is fully laid
   * out and before it is renamed into place, so a throw here leaves no
   * manifest and the item never reads installed. Present on macOS only, where
   * it ad-hoc re-signs Mach-O files whose upstream signature is invalid
   * (contentSign.ts, ADR 0039).
   */
  sealInstall?(stagingDir: string): Promise<void>;
}

/** The item with its artifact for this platform, or null when there is none. */
function payloadOf(
  item: ContentItem,
  platform: ContentPlatformKey | null,
): ContentPayload | null {
  const artifact = platform ? item.platforms[platform] : undefined;
  if (!artifact) return null;
  const { url, sha256, bytes, archive, entryPath } = artifact;
  const { id, version, license } = item;
  return { id, version, url, sha256, bytes, archive, entryPath, license };
}

export function itemStatus(
  deps: ContentDeps,
  item: ContentItem,
  platform: ContentPlatformKey | null,
): ContentItemStatus {
  const payload = payloadOf(item, platform);
  if (!payload) return { state: "unavailable" };
  const { state, entryPath, installDir } = deps.core.contentInstallState(deps.downloadsDir, payload);
  return state === "installed"
    ? { state, entryPath: entryPath!, installDir: installDir! }
    : { state };
}

/** Call once at app start, before any transfer opens. */
export function sweepStalePartials(
  deps: ContentDeps,
  items: readonly ContentItem[],
  platform: ContentPlatformKey | null,
): void {
  deps.core.contentSweepPartials(
    deps.partialDir,
    items.map((item) => payloadOf(item, platform)).filter((p) => p !== null),
  );
}

/**
 * Download, verify and install one catalog item. Aborting pauses it: the
 * partial stays and the next call resumes.
 */
export async function downloadItem(
  deps: ContentDeps,
  item: ContentItem,
  platform: ContentPlatformKey | null,
  onProgress: (p: ContentDownloadProgress) => void,
  signal: AbortSignal,
): Promise<ContentDownloadResult> {
  const payload = payloadOf(item, platform);
  if (!payload) {
    return { ok: false, error: `no artifact for this platform: ${item.id}` };
  }
  const run = new deps.core.ContentDownload();
  const cancel = (): void => run.cancel();
  if (signal.aborted) cancel();
  else signal.addEventListener("abort", cancel, { once: true });
  // Ticks and the result reach this thread by separate queues, so a tick can
  // land after the result; it would reopen an entry the queue has closed.
  let settled = false;
  const seal = deps.sealInstall;
  try {
    const { entryPath, error } = await run.run(
      deps.downloadsDir,
      deps.partialDir,
      payload,
      (phase, receivedBytes) => {
        if (!settled) {
          onProgress({ itemId: item.id, phase, receivedBytes, totalBytes: payload.bytes });
        }
      },
      seal && ((dir) => seal(dir).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)))),
    );
    if (entryPath != null) return { ok: true, entryPath };
    return error != null ? { ok: false, error } : { ok: false, cancelled: true };
  } finally {
    settled = true;
    signal.removeEventListener("abort", cancel);
  }
}

/**
 * The speech-config entries that installed managed content should create —
 * the ADR 0039 consumer's decision logic, pure so the only-if-blank rule
 * is testable. Per backend: every `speech`-tagged item must be installed to
 * form an entry (a half pair configures nothing), and an existing entry with
 * ANY non-blank path wins outright — a manual path is never overwritten, and
 * a partially-manual entry is left entirely alone (mixing provenance in one
 * entry is worse than none). Each installed item contributes every field THIS
 * PLATFORM's artifact maps (the Paraformer archive fills model AND tokens),
 * resolved against the item's install dir.
 */
export function speechAutofillPlan(
  items: readonly ContentItem[],
  platform: ContentPlatformKey | null,
  statusOf: (item: ContentItem) => ContentItemStatus,
  existingLocal: Record<string, { binary: string; model: string }>,
  join: (...parts: string[]) => string,
): Array<{ backend: string; config: { binary: string; model: string; tokens?: string } }> {
  const byBackend = new Map<
    string,
    Partial<Record<"binary" | "model" | "tokens", string>> & { complete: boolean }
  >();
  for (const item of items) {
    if (!item.speech) continue;
    const slot = byBackend.get(item.speech.backend) ?? { complete: true };
    const status = statusOf(item);
    if (status.state === "installed") {
      const fields = (platform && item.platforms[platform]?.fields) || {};
      for (const [field, rel] of Object.entries(fields)) {
        slot[field as "binary" | "model" | "tokens"] = join(
          status.installDir,
          ...rel.split("/"),
        );
      }
    } else if (status.state !== "unavailable") {
      // A catalog item this backend needs exists for the platform but is not
      // installed — the set is incomplete, so nothing is configured.
      slot.complete = false;
    }
    byBackend.set(item.speech.backend, slot);
  }

  const plan: Array<{ backend: string; config: { binary: string; model: string; tokens?: string } }> = [];
  for (const [backend, slot] of byBackend) {
    // binary + model are the universal minimum; tokens rides along whenever
    // the catalog provides it (FunASR's availability probe requires it, and
    // its model archive always carries it).
    if (!slot.complete || !slot.binary || !slot.model) continue;
    const existing = existingLocal[backend];
    if (existing && (existing.binary.trim() !== "" || existing.model.trim() !== "")) continue;
    plan.push({
      backend,
      config: {
        binary: slot.binary,
        model: slot.model,
        ...(slot.tokens ? { tokens: slot.tokens } : {}),
      },
    });
  }
  return plan;
}

/**
 * The vlm-config entries installed managed content should create — the VLM
 * twin of {@link speechAutofillPlan}, with the same only-if-blank rule: an
 * existing entry with ANY non-blank path wins outright, so a manual path is
 * never overwritten and a partially-manual entry is left entirely alone.
 *
 * Two differences from the speech plan, both from the shape of the content:
 *  - An item may serve SEVERAL backends (`VlmConsumer.backends`) — one
 *    `llama-mtmd-cli` drives Qwen3-VL and MiniCPM-V alike — so a runtime
 *    contributes its binary to every engine it names.
 *  - The minimum is binary + model + **mmproj**. A GGUF without its vision
 *    projector is text-only and `vlm::config::availability` reports NeedsModel,
 *    so a two-of-three set must configure nothing rather than write an entry
 *    the resolver would refuse.
 *
 * An engine the catalog covers only partly therefore yields no entry: `complete`
 * stays true for it (no item of its own is pending), but a field it never fills
 * keeps the set below the minimum.
 */
export function vlmAutofillPlan(
  items: readonly ContentItem[],
  platform: ContentPlatformKey | null,
  statusOf: (item: ContentItem) => ContentItemStatus,
  existingLocal: Record<string, { binary: string; model: string; mmproj: string }>,
  join: (...parts: string[]) => string,
): Array<{ backend: string; config: { binary: string; model: string; mmproj: string } }> {
  const byBackend = new Map<
    string,
    Partial<Record<"binary" | "model" | "mmproj", string>> & { complete: boolean }
  >();
  for (const item of items) {
    if (!item.vlm) continue;
    const status = statusOf(item);
    for (const backend of item.vlm.backends) {
      const slot = byBackend.get(backend) ?? { complete: true };
      if (status.state === "installed") {
        const fields = (platform && item.platforms[platform]?.fields) || {};
        for (const [field, rel] of Object.entries(fields)) {
          slot[field as "binary" | "model" | "mmproj"] = join(
            status.installDir,
            ...rel.split("/"),
          );
        }
      } else if (status.state !== "unavailable") {
        // A catalog item this backend needs exists for the platform but is not
        // installed — the set is incomplete, so nothing is configured.
        slot.complete = false;
      }
      byBackend.set(backend, slot);
    }
  }

  const plan: Array<{ backend: string; config: { binary: string; model: string; mmproj: string } }> = [];
  for (const [backend, slot] of byBackend) {
    if (!slot.complete || !slot.binary || !slot.model || !slot.mmproj) continue;
    const existing = existingLocal[backend];
    if (
      existing &&
      (existing.binary.trim() !== "" ||
        existing.model.trim() !== "" ||
        existing.mmproj.trim() !== "")
    )
      continue;
    plan.push({
      backend,
      config: { binary: slot.binary, model: slot.model, mmproj: slot.mmproj },
    });
  }
  return plan;
}
