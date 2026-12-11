import { describe, expect, it } from "vitest";

import { dictionaries } from "./i18n.js";

describe("translations", () => {
  it("have the same keys in Spanish and English, none empty", () => {
    const es = Object.keys(dictionaries.es).sort();
    expect(Object.keys(dictionaries.en).sort()).toEqual(es);
    for (const d of Object.values(dictionaries)) {
      for (const v of Object.values(d)) expect(v.trim()).not.toBe("");
    }
  });
});
