/**
 * Maps t3.chat customer data to T3 Code's HTTP quota source format
 * (`HttpQuotaResponse`, version 1), so T3 Code can show t3.chat limits under
 * Usage → Limits and in a thread's details.
 *
 * Contract: https://github.com/pingdotgg/t3code/blob/main/packages/contracts/src/providerUsageLimits.ts
 */
import type { CustomerData } from "./usage.ts";

export type QuotaWindowKind = "session" | "weekly" | "monthly" | "other";

export interface QuotaWindow {
  id: string;
  kind: QuotaWindowKind;
  label: string;
  usedPercent: number;
  resetsAt?: string;
}

export interface QuotaAccount {
  id: string;
  label: string;
  providerInstanceId?: string;
  windows: QuotaWindow[];
}

export interface HttpQuotaResponse {
  version: 1;
  accounts: QuotaAccount[];
}

export interface QuotaOptions {
  /** T3 Code provider instance that spends this quota, e.g. "pi-t3chat". */
  providerInstanceId?: string;
}

/** T3 Code's provider instance id rule (`slugSchema` in its contracts). */
const PROVIDER_INSTANCE_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

export function isValidProviderInstanceId(value: string): boolean {
  return PROVIDER_INSTANCE_ID.test(value);
}

function percent(value: number): number | undefined {
  if (!Number.isFinite(value)) return undefined;
  return Math.min(100, Math.max(0, Math.round(value * 100) / 100));
}

function isoFromEpoch(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms <= 0) return undefined;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function window(
  id: string,
  kind: QuotaWindowKind,
  label: string,
  used: number,
  resetMs: number | undefined,
): QuotaWindow | undefined {
  const usedPercent = percent(used);
  if (usedPercent === undefined) return undefined;
  const resetsAt = isoFromEpoch(resetMs);
  return { id, kind, label, usedPercent, ...(resetsAt ? { resetsAt } : {}) };
}

function planLabel(subTier: string | undefined): string {
  const tier = subTier?.trim();
  if (!tier) return "T3 Chat";
  return `T3 Chat · ${tier.charAt(0).toUpperCase()}${tier.slice(1)}`;
}

export function toHttpQuotaResponse(customer: CustomerData, options: QuotaOptions = {}): HttpQuotaResponse {
  const windows = [
    window("t3chat-base-4h", "session", "Base (4h)", customer.usageFourHourPercentage, customer.usageFourHourNextResetAt),
    window("t3chat-monthly", "monthly", "Monthly", customer.usageMonthPercentage, customer.usageMonthNextResetAt),
  ].filter((w): w is QuotaWindow => w !== undefined);

  const instance = options.providerInstanceId?.trim();
  const account: QuotaAccount = {
    id: "t3chat",
    label: planLabel(customer.subTier),
    ...(instance && isValidProviderInstanceId(instance) ? { providerInstanceId: instance } : {}),
    windows,
  };
  return { version: 1, accounts: [account] };
}
