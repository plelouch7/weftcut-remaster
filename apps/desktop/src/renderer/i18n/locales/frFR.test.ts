// What the `Resources` type cannot see in fr-FR: that each string interpolates
// what its en-US twin does, and that regional French systems reach it.
import { expect, it } from "vitest";
import i18n from "..";
import en from "./en-US";
import fr from "./fr-FR";

function strings(value: unknown, at: string, out: Map<string, string>): Map<string, string> {
  if (typeof value === "string") out.set(at, value);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) strings(child, at ? `${at}.${key}` : key, out);
  }
  return out;
}

/// Placeholders, `$t(...)` references and `<Trans>` tags, order aside.
const tokens = (text = "") => (text.match(/\{\{[^}]*\}\}|\$t\([^)]*\)|<\/?\w+>/g) ?? []).sort();

it("every fr-FR string carries the placeholders and tags of its en-US twin", () => {
  const french = strings(fr, "", new Map());
  const offenders = [...strings(en, "", new Map())]
    .filter(([key, text]) => tokens(text).join() !== tokens(french.get(key)).join())
    .map(([key]) => key);
  expect(offenders).toEqual([]);
});

it("no fr-FR string calls a placed item a calque", () => {
  const offenders = [...strings(fr, "", new Map())].filter(([, text]) => /\bcalques?\b/i.test(text)).map(([key]) => key);
  expect(offenders).toEqual([]);
});

it("a regional French system opens in French", async () => {
  const before = i18n.language;
  try {
    for (const lng of ["fr", "fr-FR", "fr-CA"]) {
      await i18n.changeLanguage(lng);
      expect(i18n.t("menu.file"), lng).toBe(fr.menu.file);
      expect(i18n.resolvedLanguage?.split("-")[0], lng).toBe("fr");
    }
  } finally {
    await i18n.changeLanguage(before);
  }
});
