/** Whether a page can take a Motif as a shared D3D texture. The Tauri shell
 * shares none yet (`src/shell/core.cjs`): Motifs travel as bitmaps and files. */
export const supportsMotifSharedTextures = async (): Promise<boolean> => false
