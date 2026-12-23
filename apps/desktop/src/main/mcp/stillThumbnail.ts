import { execFile } from 'node:child_process'

/** A still, at most 640 px wide, as base64 JPEG; null when the bundled ffmpeg
 *  (on PATH, index.ts) cannot read it. */
export function stillThumbnail(file: string): Promise<string | null> {
  return new Promise(resolve => {
    execFile('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-frames:v', '1',
      '-vf', "scale='min(640,iw)':-2", '-pix_fmt', 'yuvj420p', '-q:v', '3', '-f', 'mjpeg', 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 8 << 20, timeout: 10_000, windowsHide: true },
    (error, jpeg) => resolve(error || jpeg.length === 0 ? null : jpeg.toString('base64')))
  })
}
