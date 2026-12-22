// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { applyLut, open } = vi.hoisted(() => ({ applyLut: vi.fn(async () => {}), open: vi.fn(async (): Promise<string | null> => "/home/u/look.cube") }));
vi.mock("../ipc", () => ({ applyLut }));
vi.mock("@/bridge/dialog", () => ({ open }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
import { LutFileRow } from "./LutFileRow";
import type { EffectView, LayerSummary } from "../ipc";

const row = (lut?: string) => render(<LutFileRow layer={{ id: "L1" } as LayerSummary}
  effect={{ id: "E1", kind: "lut", enabled: true, params: {}, ...(lut ? { lut } : {}) } as EffectView} run={(fn) => () => void fn()} />);
beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

it("asks for a .cube and applies the picked file to this effect", async () => {
  row();
  expect(screen.queryByTestId("lut-file")).toBeNull();
  await userEvent.click(screen.getByTestId("lut-choose"));
  expect(open).toHaveBeenCalledWith(expect.objectContaining({ filters: [expect.objectContaining({ extensions: ["cube"] })] }));
  expect(applyLut).toHaveBeenCalledWith("L1", "E1", "/home/u/look.cube");
});

it("changes nothing when the dialog is cancelled", async () => {
  open.mockResolvedValueOnce(null);
  row("Teal-0a1b2c3d.cube");
  expect(screen.getByTestId("lut-file").textContent).toBe("Teal");
  await userEvent.click(screen.getByTestId("lut-choose"));
  expect(applyLut).not.toHaveBeenCalled();
});
