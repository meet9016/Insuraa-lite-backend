/**
 * Commission arithmetic in whole paise and basis points (1% = 100 bp), with BigInt so large
 * premiums never lose precision. Rounding: half up to the nearest paisa.
 *
 *   commission = premium x rate / 100      (Percentage)   or the entered amount (Fixed, Manual, Override)
 *   TDS        = commission x TDS rate / 100
 *   payout     = commission - TDS
 *
 * Example: net premium Rs 36,040, 10%, TDS 5% -> commission Rs 3,604.00, TDS Rs 180.20, payout Rs 3,423.80.
 */
export interface CommissionInput {
  premiumPaise: number;
  calculation: 'Percentage' | 'Fixed' | 'Manual' | 'Override';
  rateBp?: number | null;
  fixedPaise?: number | null;
  tdsBp: number;
}
export interface CommissionResult {
  commissionPaise: number;
  tdsPaise: number;
  payoutPaise: number;
}

/** a x bp / 10000, rounded half up (a, bp >= 0). */
export const applyBp = (amountPaise: number, bp: number): number => {
  const n = BigInt(amountPaise) * BigInt(bp);
  return Number((n + 5000n) / 10000n);
};

/** "12.5" / 12.5 -> 1250 bp; null when not a percentage from 0 to 100 with at most 2 decimals. */
export const percentToBp = (percent: number): number | null => {
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null;
  const bp = Math.round(percent * 100);
  return Math.abs(bp - percent * 100) < 1e-6 ? bp : null;
};

export const calculate = (input: CommissionInput): CommissionResult => {
  const commissionPaise = input.calculation === 'Percentage' ? applyBp(input.premiumPaise, input.rateBp ?? 0) : (input.fixedPaise ?? 0);
  const tdsPaise = applyBp(commissionPaise, input.tdsBp);
  return { commissionPaise, tdsPaise, payoutPaise: commissionPaise - tdsPaise };
};

/** The agent's part of the commission: a percentage of it, or an entered amount; then the agent's TDS. */
export const distribute = (input: { commissionPaise: number; type: 'Percentage' | 'Fixed' | 'Manual'; shareBp?: number | null; fixedPaise?: number | null; tdsBp: number }) => {
  const agentGrossPaise = input.type === 'Percentage' ? applyBp(input.commissionPaise, input.shareBp ?? 0) : (input.fixedPaise ?? 0);
  const agentTdsPaise = applyBp(agentGrossPaise, input.tdsBp);
  return { agentGrossPaise, agentTdsPaise, agentNetPaise: agentGrossPaise - agentTdsPaise, agencyRetainedPaise: input.commissionPaise - agentGrossPaise };
};
