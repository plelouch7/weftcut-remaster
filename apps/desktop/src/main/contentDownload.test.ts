import { describe, expect, it } from "vitest";
import type { ContentPayload } from "@weftcut/core";
import type {
  ContentArtifact,
  ContentDownloadProgress,
  ContentItem,
} from "../shared/content-download";
import type { ContentDeps } from "./contentDownload";
import {
  downloadItem,
  itemStatus,
  speechAutofillPlan,
  sweepStalePartials,
  vlmAutofillPlan,
} from "./contentDownload";

// The transfer and the install are tested in native/src/content_download.rs.
// Here: what the adapter makes of the core's answers, and the config plans.

function rawItem(): ContentItem {
  return {
    id: "test-model",
    kind: "speech-model",
    version: "rev1",
    labelKey: "x",
    license: { name: "MIT", upstreamUrl: "https://example.com" },
    platforms: {
      "win32-x64": {
        url: "https://example.com/model.bin",
        sha256: "0".repeat(64),
        bytes: 22,
        archive: "none",
        entryPath: "model.bin",
        fields: { model: "model.bin" },
      },
    },
  };
}

/** The same item, with its win32 artifact filling the given config fields. */
function withFields(
  item: ContentItem,
  fields: ContentArtifact["fields"],
): ContentItem {
  return {
    ...item,
    platforms: { "win32-x64": { ...item.platforms["win32-x64"]!, fields } },
  };
}

interface Run {
  tick: (phase: ContentDownloadProgress["phase"], receivedBytes: number) => void;
  seal: ((dir: string) => Promise<string | null>) | null | undefined;
  resolve: (outcome: { entryPath?: string; error?: string }) => void;
  cancelled: boolean;
}

/** A core whose one run parks until the test ends it. */
function scriptedCore() {
  const runs: Run[] = [];
  const swept: ContentPayload[][] = [];
  const core = {
    ContentDownload: class {
      private cancelled = false;
      private current: Run | null = null;
      cancel(): void {
        this.cancelled = true;
        if (this.current) this.current.cancelled = true;
      }
      run(_d: string, _p: string, _i: ContentPayload, tick: Run["tick"], seal: Run["seal"]) {
        return new Promise((resolve) => {
          this.current = { tick, seal, resolve, cancelled: this.cancelled };
          runs.push(this.current);
        });
      }
    },
    contentInstallState: () => ({ state: "installed", entryPath: "/d/model.bin", installDir: "/d" }),
    contentSweepPartials: (_dir: string, items: ContentPayload[]) => { swept.push(items); },
  } as unknown as ContentDeps["core"];
  const deps: ContentDeps = { core, downloadsDir: "/downloads", partialDir: "/partials" };
  return { deps, runs, swept };
}

describe("the core adapter", () => {
  it("an item without an artifact for this platform never reaches the core", async () => {
    const { deps, runs, swept } = scriptedCore();
    expect(itemStatus(deps, rawItem(), null)).toEqual({ state: "unavailable" });
    expect(await downloadItem(deps, rawItem(), "linux-x64", () => {}, new AbortController().signal))
      .toEqual({ ok: false, error: "no artifact for this platform: test-model" });
    expect(runs).toEqual([]);
    sweepStalePartials(deps, [rawItem()], "linux-x64");
    expect(swept).toEqual([[]]);
  });

  it("an install reports its ticks against the pinned size, and none after its result", async () => {
    const { deps, runs } = scriptedCore();
    const ticks: ContentDownloadProgress[] = [];
    const done = downloadItem(deps, rawItem(), "win32-x64", (p) => ticks.push(p), new AbortController().signal);
    runs[0]!.tick("download", 8);
    runs[0]!.resolve({ entryPath: "/d/model.bin" });
    expect(await done).toEqual({ ok: true, entryPath: "/d/model.bin" });
    runs[0]!.tick("verify", 22);
    expect(ticks).toEqual([
      { itemId: "test-model", phase: "download", receivedBytes: 8, totalBytes: 22 },
    ]);
  });

  it("a failure carries the core's message; an abort cancels the run and is quiet", async () => {
    const { deps, runs } = scriptedCore();
    const failed = downloadItem(deps, rawItem(), "win32-x64", () => {}, new AbortController().signal);
    runs[0]!.resolve({ error: "HTTP 503" });
    expect(await failed).toEqual({ ok: false, error: "HTTP 503" });

    const controller = new AbortController();
    const paused = downloadItem(deps, rawItem(), "win32-x64", () => {}, controller.signal);
    expect(runs[1]!.cancelled).toBe(false);
    controller.abort();
    expect(runs[1]!.cancelled).toBe(true);
    runs[1]!.resolve({});
    expect(await paused).toEqual({ ok: false, cancelled: true });

    void downloadItem(deps, rawItem(), "win32-x64", () => {}, controller.signal);
    expect(runs[2]!.cancelled).toBe(true);
  });

  it("a seal failure reaches the core as a message, not a rejection", async () => {
    const { deps, runs } = scriptedCore();
    const sealed: string[] = [];
    deps.sealInstall = async (dir) => {
      sealed.push(dir);
      if (sealed.length === 2) throw new Error("codesign exited 1");
    };
    void downloadItem(deps, rawItem(), "win32-x64", () => {}, new AbortController().signal);
    expect(await runs[0]!.seal!("/staging")).toBeNull();
    expect(await runs[0]!.seal!("/staging")).toBe("codesign exited 1");
    expect(sealed).toEqual(["/staging", "/staging"]);
  });
});

describe("speechAutofillPlan — the only-if-blank / whole-set consumer rules", () => {
  const join = (...parts: string[]) => parts.join("/");
  const runtime: ContentItem = {
    ...withFields(rawItem(), { binary: "bin/cli.exe" }),
    id: "engine",
    kind: "speech-runtime",
    speech: { backend: "whisper_cpp" },
  };
  const model: ContentItem = {
    ...withFields(rawItem(), { model: "m.bin" }),
    id: "model",
    kind: "speech-model",
    speech: { backend: "whisper_cpp" },
  };
  const installed = (dir: string) =>
    ({ state: "installed", entryPath: `${dir}/x`, installDir: dir }) as const;

  it("both installed + blank config → one entry with fields resolved against install dirs", () => {
    const plan = speechAutofillPlan(
      [runtime, model],
      "win32-x64",
      (i) => installed(i.id === "engine" ? "/dl/engine/v1" : "/dl/model/v1"),
      {},
      join,
    );
    expect(plan).toEqual([
      {
        backend: "whisper_cpp",
        config: { binary: "/dl/engine/v1/bin/cli.exe", model: "/dl/model/v1/m.bin" },
      },
    ]);
  });

  it("one archive can fill several fields (the Paraformer model+tokens shape)", () => {
    const funasrRuntime: ContentItem = {
      ...withFields(rawItem(), { binary: "sherpa/bin/sherpa-onnx-offline.exe" }),
      id: "fa-engine",
      speech: { backend: "funasr" },
    };
    const funasrModel: ContentItem = {
      ...withFields(rawItem(), {
        model: "para/model.int8.onnx",
        tokens: "para/tokens.txt",
      }),
      id: "fa-model",
      speech: { backend: "funasr" },
    };
    const plan = speechAutofillPlan(
      [funasrRuntime, funasrModel],
      "win32-x64",
      (i) => installed(i.id === "fa-engine" ? "/dl/fa-e/1" : "/dl/fa-m/1"),
      {},
      join,
    );
    expect(plan).toEqual([
      {
        backend: "funasr",
        config: {
          binary: "/dl/fa-e/1/sherpa/bin/sherpa-onnx-offline.exe",
          model: "/dl/fa-m/1/para/model.int8.onnx",
          tokens: "/dl/fa-m/1/para/tokens.txt",
        },
      },
    ]);
  });

  it("a half set configures nothing (engine installed, model missing)", () => {
    const plan = speechAutofillPlan(
      [runtime, model],
      "win32-x64",
      (i) =>
        i.id === "engine" ? installed("/dl/engine/v1") : { state: "not_installed" },
      {},
      join,
    );
    expect(plan).toEqual([]);
  });

  it("any manual path wins outright — even a partially-filled manual entry", () => {
    const statusOf = (i: ContentItem) =>
      installed(i.id === "engine" ? "/dl/engine/v1" : "/dl/model/v1");
    expect(
      speechAutofillPlan(
        [runtime, model],
        "win32-x64",
        statusOf,
        { whisper_cpp: { binary: "C:/my/whisper.exe", model: "" } },
        join,
      ),
    ).toEqual([]);
    expect(
      speechAutofillPlan(
        [runtime, model],
        "win32-x64",
        statusOf,
        { whisper_cpp: { binary: "", model: "C:/my/model.bin" } },
        join,
      ),
    ).toEqual([]);
  });

  it("an all-blank existing entry counts as blank and is filled", () => {
    const plan = speechAutofillPlan(
      [runtime, model],
      "win32-x64",
      (i) => installed(i.id === "engine" ? "/e" : "/m"),
      { whisper_cpp: { binary: "", model: "  " } },
      join,
    );
    expect(plan).toHaveLength(1);
  });

  it("one item, two platforms: each fills the path ITS artifact carries", () => {
    const dual: ContentItem = {
      ...rawItem(),
      id: "engine",
      kind: "speech-runtime",
      speech: { backend: "whisper_cpp" },
      platforms: {
        "win32-x64": {
          ...rawItem().platforms["win32-x64"]!,
          fields: { binary: "Release/whisper-cli.exe" },
        },
        "linux-x64": {
          ...rawItem().platforms["win32-x64"]!,
          fields: { binary: "whisper-bin-ubuntu-x64/whisper-cli" },
        },
      },
    };
    const dualModel: ContentItem = {
      ...model,
      platforms: {
        ...model.platforms,
        "linux-x64": {
          ...rawItem().platforms["win32-x64"]!,
          fields: { model: "m.bin" },
        },
      },
    };
    const plan = speechAutofillPlan(
      [dual, dualModel],
      "linux-x64",
      (i) => installed(i.id === "engine" ? "/e" : "/m"),
      {},
      join,
    );
    expect(plan).toEqual([
      {
        backend: "whisper_cpp",
        config: { binary: "/e/whisper-bin-ubuntu-x64/whisper-cli", model: "/m/m.bin" },
      },
    ]);
  });

  it("platform-unavailable items don't block the set (they're not part of it here)", () => {
    const other: ContentItem = {
      ...withFields(rawItem(), { tokens: "t.txt" }),
      id: "other-os-tokens",
      speech: { backend: "whisper_cpp" },
    };
    const plan = speechAutofillPlan(
      [runtime, model, other],
      "win32-x64",
      (i) =>
        i.id === "other-os-tokens"
          ? { state: "unavailable" }
          : installed(i.id === "engine" ? "/e" : "/m"),
      {},
      join,
    );
    expect(plan).toEqual([
      { backend: "whisper_cpp", config: { binary: "/e/bin/cli.exe", model: "/m/m.bin" } },
    ]);
  });
});

describe("vlmAutofillPlan — same rules, plus mmproj and multi-backend items", () => {
  const join = (...parts: string[]) => parts.join("/");
  const runtime: ContentItem = {
    ...withFields(rawItem(), { binary: "llama-mtmd-cli.exe" }),
    id: "engine",
    kind: "vlm-runtime",
    vlm: { backends: ["qwen3_vl"] },
  };
  const model: ContentItem = {
    ...withFields(rawItem(), { model: "q.gguf" }),
    id: "model",
    kind: "vlm-model",
    vlm: { backends: ["qwen3_vl"] },
  };
  const mmproj: ContentItem = {
    ...withFields(rawItem(), { mmproj: "mm.gguf" }),
    id: "mmproj",
    kind: "vlm-model",
    vlm: { backends: ["qwen3_vl"] },
  };
  const installed = (dir: string) =>
    ({ state: "installed", entryPath: `${dir}/x`, installDir: dir }) as const;
  const allInstalled = (i: ContentItem) => installed(`/dl/${i.id}/v1`);

  it("all three installed + blank config → one entry with paths under their install dirs", () => {
    expect(vlmAutofillPlan([runtime, model, mmproj], "win32-x64", allInstalled, {}, join)).toEqual([
      {
        backend: "qwen3_vl",
        config: {
          binary: "/dl/engine/v1/llama-mtmd-cli.exe",
          model: "/dl/model/v1/q.gguf",
          mmproj: "/dl/mmproj/v1/mm.gguf",
        },
      },
    ]);
  });

  it("a model without its projector configures NOTHING — vision needs all three", () => {
    // The distinguishing rule against speech: binary+model is a complete set
    // there, and only two thirds of one here.
    const plan = vlmAutofillPlan(
      [runtime, model, mmproj],
      "win32-x64",
      (i) => (i.id === "mmproj" ? { state: "not_installed" } : allInstalled(i)),
      {},
      join,
    );
    expect(plan).toEqual([]);
  });

  it("a shared runtime contributes its binary to every backend it names", () => {
    const shared: ContentItem = {
      ...runtime,
      vlm: { backends: ["qwen3_vl", "minicpm_v"] },
    };
    const miniModel: ContentItem = {
      ...withFields(rawItem(), { model: "mini.gguf" }),
      id: "mini-model",
      vlm: { backends: ["minicpm_v"] },
    };
    const miniMmproj: ContentItem = {
      ...withFields(rawItem(), { mmproj: "mini-mm.gguf" }),
      id: "mini-mmproj",
      vlm: { backends: ["minicpm_v"] },
    };
    const plan = vlmAutofillPlan(
      [shared, model, mmproj, miniModel, miniMmproj],
      "win32-x64",
      allInstalled,
      {},
      join,
    );
    expect(plan).toHaveLength(2);
    expect(plan.map((p) => p.backend).sort()).toEqual(["minicpm_v", "qwen3_vl"]);
    // BOTH engines resolve the same runtime install dir for their binary.
    for (const p of plan)
      expect(p.config.binary).toBe("/dl/engine/v1/llama-mtmd-cli.exe");
  });

  it("a backend the shared runtime names but has no model for yields no entry", () => {
    const shared: ContentItem = {
      ...runtime,
      vlm: { backends: ["qwen3_vl", "minicpm_v"] },
    };
    const plan = vlmAutofillPlan([shared, model, mmproj], "win32-x64", allInstalled, {}, join);
    expect(plan.map((p) => p.backend)).toEqual(["qwen3_vl"]);
  });

  it("any manual path wins outright — mmproj alone is enough to leave the entry alone", () => {
    expect(
      vlmAutofillPlan([runtime, model, mmproj], "win32-x64", allInstalled, {
        qwen3_vl: { binary: "", model: "", mmproj: "C:/my/mm.gguf" },
      }, join),
    ).toEqual([]);
  });

  it("an all-blank existing entry counts as blank and is filled", () => {
    const plan = vlmAutofillPlan([runtime, model, mmproj], "win32-x64", allInstalled, {
      qwen3_vl: { binary: "", model: "  ", mmproj: "" },
    }, join);
    expect(plan).toHaveLength(1);
  });

  it("ignores items with no vlm consumer (the speech catalog rows)", () => {
    const speechOnly: ContentItem = {
      ...withFields(rawItem(), { binary: "cli.exe" }),
      id: "whisper",
      speech: { backend: "whisper_cpp" },
    };
    const plan = vlmAutofillPlan(
      [speechOnly, runtime, model, mmproj],
      "win32-x64",
      allInstalled,
      {},
      join,
    );
    expect(plan).toHaveLength(1);
    expect(plan[0].backend).toBe("qwen3_vl");
  });
});
