// The word highlight through the real app: switched on in the Captions panel,
// it reaches the file the export Worker writes, one word at a time at the
// transcript's own times (docs/captions.md § Word highlight).

import { expect, test } from "@playwright/test";
import { execFileSync } from "node:child_process";
import path from "node:path";

import { dockPanel, driveExport, invokeCmd, launchApp, newProject, summary, tmpDir } from "./helpers/driver";

const CANVAS = { width: 640, height: 360, fpsNum: 30, fpsDen: 1 };
const TEXT = "alpha bravo charlie";
/// Unlike the shares an estimate would give, so a frame between two words tells
/// a transcribed time from a guessed one: guessed, "charlie" starts at 1.8 s.
const WORDS = [
  { text: "alpha", t_start_us: 300_000, t_end_us: 600_000 },
  { text: "bravo", t_start_us: 2_000_000, t_end_us: 2_300_000 },
  { text: "charlie", t_start_us: 2_500_000, t_end_us: 2_900_000 },
];

/// The highlighted pixels of one exported frame: how many, and their mean x.
/// The frame is black and the caption white inside black, so only a lit word
/// is saturated.
function litAt(file: string, seconds: number): { count: number; x: number } {
  const rgb = execFileSync(
    "ffmpeg",
    ["-v", "error", "-i", file, "-ss", String(seconds), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
    { maxBuffer: 4 * CANVAS.width * CANVAS.height },
  );
  expect(rgb.length).toBe(CANVAS.width * CANVAS.height * 3);
  let count = 0;
  let sum = 0;
  for (let i = 0; i < rgb.length; i += 3) {
    if (rgb[i]! - rgb[i + 2]! < 100) continue;
    count += 1;
    sum += (i / 3) % CANVAS.width;
  }
  return { count, x: count > 0 ? sum / count : NaN };
}

test("the word highlight switched on in the panel is burned into the export, word by word", async () => {
  test.setTimeout(180_000);
  const { app, page } = await launchApp();
  try {
    await newProject(page, { parentFolder: tmpDir("weftcut-words-"), name: "word-highlight", canvas: CANVAS });
    const project = await summary(page);
    await invokeCmd(page, "apply_transcripts", {
      project_id: project.project_id,
      composition_id: project.root_id,
      source_ids: [],
      transcripts: [{ word_timing: "exact", segments: [{ text: TEXT, t_start_us: 0, t_end_us: 3_000_000, words: WORDS }] }],
    });
    // Closed in a new profile: opened from the View menu.
    await page.locator(".menu-trigger").nth(2).click();
    await page.locator(".app-menu-item").filter({ hasText: /^Caption$/ }).click();
    const panel = dockPanel(page, "caption");
    await panel.getByRole("switch").click();
    await expect(panel.getByRole("switch")).toBeChecked();

    const file = path.join(tmpDir("weftcut-words-out-"), "words.mp4");
    const { done } = await driveExport(page, { outputAbsPath: file }, { hook: "exportTimeline", timeout: 120_000 });
    if (!done.ok) throw new Error("export failed: " + done.error);

    expect(litAt(file, 0.1).count).toBe(0);
    const [alpha, held, bravo, charlie] = [0.45, 1.9, 2.2, 2.7].map((s) => litAt(file, s)) as [Lit, Lit, Lit, Lit];
    for (const word of [alpha, held, bravo, charlie]) expect(word.count).toBeGreaterThan(0);
    expect(held.x).toBeCloseTo(alpha.x, 0);
    expect(bravo.x).toBeGreaterThan(alpha.x);
    expect(charlie.x).toBeGreaterThan(bravo.x);
  } finally {
    await app.close();
  }
});

type Lit = ReturnType<typeof litAt>;
