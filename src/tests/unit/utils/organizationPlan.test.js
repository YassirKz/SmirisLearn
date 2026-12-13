import { describe, expect, it } from "vitest";
import {
  getOrganizationPlanLabel,
  normalizeOrganizationPlan,
} from "../../../utils/organizationPlan";

describe("organization plan helpers", () => {
  it("normalizes missing and padded plan values", () => {
    expect(normalizeOrganizationPlan(null)).toBe("free");
    expect(normalizeOrganizationPlan("  ")).toBe("free");
    expect(normalizeOrganizationPlan(" UNLIMITED ")).toBe("unlimited");
  });

  it("labels known plans without treating unknown plans as free", () => {
    expect(getOrganizationPlanLabel(null)).toBe("Gratuit");
    expect(getOrganizationPlanLabel("unlimited")).toBe("Unlimited");
    expect(getOrganizationPlanLabel("enterprise")).toBe("enterprise");
  });
});
