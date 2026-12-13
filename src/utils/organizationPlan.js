const PLAN_LABELS = {
  free: "Gratuit",
  starter: "Starter",
  business: "Business",
  unlimited: "Unlimited",
};

export function normalizeOrganizationPlan(plan) {
  return typeof plan === "string" && plan.trim()
    ? plan.trim().toLowerCase()
    : "free";
}

export function getOrganizationPlanLabel(plan) {
  const normalizedPlan = normalizeOrganizationPlan(plan);
  return PLAN_LABELS[normalizedPlan] ?? normalizedPlan;
}
