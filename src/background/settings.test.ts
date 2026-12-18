// The settings file, without a phone: a saved object gets every field this version knows, and a saved value wins.
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, withDefaults } from "./settings";

describe("withDefaults", () => {
  it("adds the fields a file saved before they existed does not have", () => {
    const settings = withDefaults({ backgroundSync: true });
    expect(settings.agentSync).toBe(DEFAULT_SETTINGS.agentSync);
    expect(settings.agentSync).toBe(false);
    expect(settings.checkInTime).toBe(DEFAULT_SETTINGS.checkInTime);
  });

  it("keeps what the person saved", () => {
    expect(withDefaults({ backgroundSync: true, bedtimeLeadMin: 45 })).toEqual({ ...DEFAULT_SETTINGS, backgroundSync: true, bedtimeLeadMin: 45 });
    expect(withDefaults({ agentSync: true }).agentSync).toBe(true);
  });
});