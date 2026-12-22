// An adjustment clip's node (ADR 0203): the picture composited under the clip,
// with the clip's effects on it.
//
// Normally that picture's own nodes move into `group` and the filters run over
// the group, at the target's precision. When the result mixes with the
// untouched picture (a mask, a blend mode), the nodes are drawn once into a
// texture instead: `original` shows it as it is, `copy` over it with filters.

import { Container, Rectangle, RenderTexture, Sprite, Texture, type Renderer } from "pixi.js";
import type { StageableSprite } from "./StageableSprite";

export class AdjustmentSprite implements StageableSprite {
  private readonly group = new Container();
  private readonly original = new Sprite();
  private readonly copy = new Sprite();
  private readonly frame = new Rectangle();
  private rt: RenderTexture | null = null;
  private mixes = false;

  constructor() {
    // The whole frame, whatever is drawn in it: an effect's extent must not
    // follow the clips below.
    this.group.filterArea = this.copy.filterArea = this.frame;
  }

  get displayObject(): Container { return this.mixes ? this.copy : this.group; }
  get stageReady(): boolean { return true; }
  localFrame(): Rectangle { return this.frame; }

  /** Adopt the nodes under the clip; returns the untouched picture to stage
   *  first, when the clip mixes with it. */
  take(below: Container[], mixes: boolean, width: number, height: number): Container | null {
    if (below.length > 0) this.group.addChild(...below);
    this.frame.width = width;
    this.frame.height = height;
    this.mixes = mixes;
    if (!mixes) { this.freeTexture(); return null; }
    if (this.rt?.width !== width || this.rt.height !== height) {
      this.freeTexture();
      this.rt = RenderTexture.create({ width, height, format: "rgba8unorm" });
      this.original.texture = this.copy.texture = this.rt;
    }
    this.group.filters = [];
    return this.original;
  }

  /** Draw the adopted nodes into the texture both sprites show. */
  render(renderer: Renderer): void {
    if (!this.rt) return;
    renderer.render({ container: this.group, target: this.rt, clear: true, clearColor: [0, 0, 0, 0] });
  }

  /** Let go of the nodes, which their own sprites own. */
  release(): void { this.group.removeChildren(); }

  dispose(): void {
    this.release();
    this.freeTexture();
    this.group.destroy();
    this.original.destroy();
    this.copy.destroy();
  }

  private freeTexture(): void {
    if (!this.rt) return;
    this.original.texture = this.copy.texture = Texture.EMPTY;
    this.rt.destroy(true);
    this.rt = null;
  }
}
