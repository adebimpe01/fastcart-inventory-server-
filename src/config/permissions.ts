
// Single source of truth for permission keys and per-role defaults.
export const PERMISSION_GROUPS = {
  Dashboard: ["dashboard.view", "reports.view"],
  Sales: ["sales.create", "sales.discount", "sales.refund", "sales.viewAll"],
  Inventory: ["inventory.view", "inventory.update", "inventory.receive", "inventory.delete"],
  Restock: ["suppliers.manage", "purchaseOrders.create"],
  Customers: ["customers.view", "customers.register", "customers.delete"],
  Administration: ["employees.manage", "stores.manage", "settings.manage", "billing.manage"],
  "AI Assistant": ["ai.use", "ai.viewSales", "ai.viewFinancials"],
} as const;

export type Permission = (typeof PERMISSION_GROUPS)[keyof typeof PERMISSION_GROUPS][number];
export const ALL_PERMISSIONS = Object.values(PERMISSION_GROUPS).flat() as Permission[];

export type RoleKey =
  | "OWNER" | "ADMIN" | "MANAGER" | "CASHIER" | "SALES_REP" | "STOREKEEPER" | "PHARMACIST";

export const ROLE_DEFAULTS: Record<RoleKey, Permission[]> = {
  OWNER: ALL_PERMISSIONS,
  ADMIN: ALL_PERMISSIONS.filter((p) => p !== "billing.manage"),

  MANAGER: [
    "dashboard.view", "reports.view",
    "sales.create", "sales.discount", "sales.refund", "sales.viewAll",
    "inventory.view", "inventory.update", "inventory.receive",
    "suppliers.manage", "purchaseOrders.create",
    "customers.view", "customers.register",
    "ai.use", "ai.viewSales", "ai.viewFinancials",
  ],

  CASHIER: [
    "sales.create", "inventory.view", "customers.view", "customers.register",
    "ai.use", "ai.viewSales",
  ],

  SALES_REP: [
    "sales.create", "sales.discount", "inventory.view",
    "customers.view", "customers.register",
    "ai.use", "ai.viewSales",
  ],

  STOREKEEPER: [
    "inventory.view", "inventory.update", "inventory.receive", "purchaseOrders.create",
    "ai.use",
  ],

  PHARMACIST: [
    "sales.create", "inventory.view", "inventory.update",
    "customers.view", "customers.register",
    "ai.use", "ai.viewSales",
  ],
};

export const isValidPermission = (p: string): p is Permission =>
  
  (ALL_PERMISSIONS as readonly string[]).includes(p);
