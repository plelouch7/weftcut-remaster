// Finds the people in a stretch of video, frame by frame, with MediaPipe's
// selfie segmenter, and answers a `.matte` file (ADR 0206).
import { ImageSegmenter } from "@mediapipe/tasks-vision";
import wasmLoaderPath from "@mediapipe/tasks-vision/vision_wasm_module_internal.js?url";
import wasmBinaryPath from "@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url";
import { deflateSync } from "fflate";
import { CanvasSink } from "mediabunny";
import { encodeMatte, type MatteFrame } from "../../shared/effects/matte";
import { openMediaInput } from "../render/decoder/mediaInput";
import modelUrl from "./selfie_segmenter.tflite?url";
import { localOnly } from "./localOnly";

/// The model's own input and output side.
const SIDE = 256;

export interface MatteRequest { url: string; mediaId: string; fromUs: number; toUs: number }
export type MatteReply = { progress: number } | { matte: Uint8Array<ArrayBuffer> } | { error: string };

const post = self as unknown as { postMessage(message: MatteReply, transfer?: Transferable[]): void };

async function analyse({ url, mediaId, fromUs, toUs }: MatteRequest): Promise<Uint8Array<ArrayBuffer>> {
  self.fetch = localOnly(self.fetch.bind(self), [self.location.href, url]);
  const segmenter = await ImageSegmenter.createFromOptions({ wasmLoaderPath, wasmBinaryPath }, {
    baseOptions: { modelAssetPath: modelUrl, delegate: "CPU" },
    runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false,
  });
  const media = await openMediaInput(url);
  try {
    // Unrotated and stretched to the square: the layout of the texture the
    // filter covers, and what the model was trained on.
    const sink = new CanvasSink(media.videoTrack, { width: SIDE, height: SIDE, fit: "fill", rotation: 0, poolSize: 2 });
    const frames: MatteFrame[] = [];
    for await (const { canvas, timestamp } of sink.canvases(fromUs / 1e6, toUs / 1e6)) {
      const ptsUs = Math.round(timestamp * 1e6);
      if (frames.length > 0 && ptsUs <= frames.at(-1)!.ptsUs) continue;
      // The clock only has to rise: frames are told apart by it, not timed.
      const result = segmenter.segmentForVideo(canvas, frames.length + 1);
      frames.push({ ptsUs, deflated: deflateSync(result.confidenceMasks![0]!.getAsUint8Array()) });
      result.close();
      post.postMessage({ progress: Math.min(1, Math.max(0, (ptsUs - fromUs) / (toUs - fromUs))) });
    }
    if (frames.length === 0) throw new Error("the video has no picture in this range");
    return encodeMatte(mediaId, SIDE, SIDE, frames);
  } finally {
    media.dispose();
    segmenter.close();
  }
}

self.onmessage = ({ data }: MessageEvent<MatteRequest>) => {
  analyse(data).then(
    (matte) => post.postMessage({ matte }, [matte.buffer]),
    (e: unknown) => post.postMessage({ error: e instanceof Error ? e.message : String(e) }),
  );
};
