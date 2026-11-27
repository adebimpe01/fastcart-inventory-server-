// Single source of truth for plans (the UI reads these from the API).
export type PlanKey = "BASIC" | "PRO" | "ENTERPRISE";

export const PLANS: Record<PlanKey, { name: string; price: number; maxStores: number | null; popular?: boolean; features: string[] }> = {
  BASIC: { name: "Basic", price: 9900, maxStores: 1, features: ["Up to 1 store", "Basic reports", "Email support"] },
  PRO: { name: "Pro", price: 19900, maxStores: 3, popular: true, features: ["Up to 3 stores", "Advanced reports", "Priority support"] },
  ENTERPRISE: { name: "Enterprise", price: 49900, maxStores: null, features: ["Unlimited stores", "Premium support", "Custom features"] },
};

export const planOf = (plan: string) => PLANS[(plan as PlanKey) in PLANS ? (plan as PlanKey) : "BASIC"];
