// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const ipc = vi.hoisted(() => ({
  socialStatus: vi.fn(), socialTarget: vi.fn(), socialPost: vi.fn(), socialCancel: vi.fn(), socialConnect: vi.fn(), socialDisconnect: vi.fn(),
}));
vi.mock("../ipc", () => ipc);
vi.mock("@/bridge/events", () => ({ listen: async () => () => {} }));
vi.mock("@/bridge/shell", () => ({ open: vi.fn() }));
import i18n from "../i18n";
import { SocialPostDialog } from "./SocialPostDialog";

const status = (connected: boolean) => Object.fromEntries(["youtube", "tiktok", "facebook", "x"].map(n => [n, { configured: connected, connected }]));
const show = (file = "C:/Videos/film.mp4", durationUs = 5_000_000) =>
  render(<SocialPostDialog jobId="job" outputPath={file} durationUs={durationUs} onClose={vi.fn()} />);
const pick = async (user: ReturnType<typeof userEvent.setup>, label: string, option: string) => {
  await user.click(await screen.findByRole("combobox", { name: label }));
  await user.click(await screen.findByRole("option", { name: option }));
};
const submit = () => screen.getByRole<HTMLButtonElement>("button", { name: "Post" });

beforeEach(async () => {
  await i18n.changeLanguage("en-US");
  ipc.socialStatus.mockResolvedValue(status(true));
  ipc.socialTarget.mockResolvedValue({});
  ipc.socialPost.mockResolvedValue({ url: "https://youtu.be/vid" });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it("asks for the account in place when none is connected", async () => {
  ipc.socialStatus.mockResolvedValue(status(false));
  show();
  expect(await screen.findByRole("button", { name: "Connect" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Post" })).toBeNull();
});

it("posts to YouTube only once a title and an audience are chosen", async () => {
  const user = userEvent.setup();
  show();
  await user.type(await screen.findByRole("textbox", { name: "Title" }), "My film");
  expect(submit().disabled).toBe(true);
  await pick(user, "Who can see it", "Unlisted");
  await user.click(submit());
  expect(ipc.socialPost).toHaveBeenCalledWith(expect.objectContaining({ network: "youtube", jobId: "job", title: "My film", privacy: "unlisted" }));
  expect(await screen.findByRole("button", { name: "Open the post" })).toBeTruthy();
});

it("TikTok starts with nothing allowed and refuses private branded content", async () => {
  ipc.socialTarget.mockResolvedValue({ account: "Maker", tiktok: { privacy: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"], comment: true, duet: false, stitch: true, maxDurationS: 60 } });
  const user = userEvent.setup();
  show();
  await pick(user, "Network", "TikTok");
  expect(await screen.findByText("Posting as Maker")).toBeTruthy();
  for (const box of screen.getAllByRole("checkbox")) expect(box.getAttribute("aria-checked")).toBe("false");
  expect(submit().disabled).toBe(true);
  await pick(user, "Who can see it", "Only me");
  expect(submit().disabled).toBe(false);
  await user.click(screen.getByRole("checkbox", { name: "Disclose commercial content" }));
  expect(submit().disabled).toBe(true);
  await user.click(screen.getByRole("checkbox", { name: /^Branded content/ }));
  expect(submit().disabled).toBe(true);
  await pick(user, "Who can see it", "Everyone");
  expect(submit().disabled).toBe(false);
});

it("names the file types a network takes instead of failing after the upload", async () => {
  const user = userEvent.setup();
  show("C:/Videos/film.mkv");
  await pick(user, "Network", "X");
  expect((await screen.findByRole("alert")).textContent).toContain("MP4, MOV");
  expect(screen.queryByRole("button", { name: "Post" })).toBeNull();
});
