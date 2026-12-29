/**
 * Unified payment list for the super admin console (/api/v1/platform/payments).
 *
 * Combines:
 *   1. Razorpay payments fetched server-to-server from mini-insurra-payment-backend
 *      (GET ${PAYMENT_API_URL}/api/razorpay/internal/payments with x-internal-key).
 *   2. Platform MongoDB Payment records (manual/offline payments activated on /tenants/:id
 *      and any gateway payments persisted in MongoDB).
 * Deduplicates by Razorpay payment ID and supports status / source / tenantId / search filters.
 */
import { Types } from 'mongoose';
import { env } from '../../../config/env.js';
import { Payment } from './payment.model.js';

export type PaymentSource = 'razorpay' | 'manual' | 'stripe';

export interface UnifiedPaymentItem {
  id: string;
  orderId: string | null;
  source: PaymentSource;
  checkoutMode: 'external' | 'admin' | 'manual';
  tenantId: string | null;
  tenantName: string | null;
  customerName: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  planId: string | null;
  planName: string | null;
  interval: string | null;
  amountInPaise: number;
  currency: string;
  status: string;
  method: string | null;
  description: string | null;
  errorDescription: string | null;
  dateIso: string;
}

export interface ListPlatformPaymentsQuery {
  tenantId?: string;
  status?: string;
  source?: string;
  search?: string;
  page?: number;
  limit?: number;
}

interface RemoteRazorpayPayment {
  id: string;
  orderId?: string;
  amount?: number;
  currency?: string;
  status?: string;
  method?: string;
  planId?: string;
  planName?: string;
  interval?: string;
  tenantId?: string;
  tenantName?: string;
  customerName?: string;
  customerEmail?: string;
  customerPhone?: string;
  description?: string;
  checkoutMode?: string;
  errorDescription?: string;
  createdAt?: number;
}

const normalizeStatus = (raw?: string | null): string => {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'captured' || s === 'paid') return 'paid';
  if (s === 'authorized') return 'authorized';
  if (s === 'failed') return 'failed';
  if (s === 'refunded') return 'refunded';
  return s || 'pending';
};

async function fetchRemoteRazorpayPayments(tenantId?: string): Promise<{
  items: UnifiedPaymentItem[];
  warning: string | null;
}> {
  if (!env.PAYMENT_API_URL || !env.PAYMENT_INTERNAL_KEY) {
    return {
      items: [],
      warning: 'Payment service (PAYMENT_API_URL / PAYMENT_INTERNAL_KEY) is not configured. Showing recorded platform payments only.',
    };
  }

  try {
    const url = new URL('/api/razorpay/internal/payments', env.PAYMENT_API_URL);
    url.searchParams.set('count', '500');
    if (tenantId) url.searchParams.set('tenantId', tenantId);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    const res = await fetch(url.toString(), {
      method: 'GET',
      headers: {
        'x-internal-key': env.PAYMENT_INTERNAL_KEY,
        Accept: 'application/json',
      },
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    if (!res.ok) {
      let msg = `Payment service returned HTTP ${res.status}.`;
      try {
        const body = (await res.json()) as { message?: string };
        if (body?.message) msg = body.message;
      } catch {
        // Keep HTTP status message
      }
      return { items: [], warning: `Could not load live Razorpay payments: ${msg}` };
    }

    const payload = (await res.json()) as { items?: RemoteRazorpayPayment[] };
    const remoteItems = Array.isArray(payload?.items) ? payload.items : [];

    const mapped: UnifiedPaymentItem[] = remoteItems.map((rp) => ({
      id: rp.id,
      orderId: rp.orderId || null,
      source: 'razorpay',
      checkoutMode: rp.checkoutMode === 'external' ? 'external' : 'admin',
      tenantId: rp.tenantId || null,
      tenantName: rp.tenantName || null,
      customerName: rp.customerName || null,
      customerEmail: rp.customerEmail || null,
      customerPhone: rp.customerPhone || null,
      planId: rp.planId || null,
      planName: rp.planName || null,
      interval: rp.interval || null,
      amountInPaise: Number(rp.amount ?? 0),
      currency: (rp.currency || 'INR').toUpperCase(),
      status: normalizeStatus(rp.status),
      method: rp.method && rp.method !== 'N/A' ? rp.method : null,
      description: rp.description || null,
      errorDescription: rp.errorDescription || null,
      dateIso: new Date((Number(rp.createdAt || 0) || Math.floor(Date.now() / 1000)) * 1000).toISOString(),
    }));

    return { items: mapped, warning: null };
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Network error';
    return {
      items: [],
      warning: `Could not reach payment service (${reason}). Showing recorded platform payments only.`,
    };
  }
}

export async function listAllPayments(query: ListPlatformPaymentsQuery = {}) {
  const tenantId = query.tenantId?.trim() || '';
  const statusFilter = query.status?.trim().toLowerCase() || '';
  const sourceFilter = query.source?.trim().toLowerCase() || '';
  const search = query.search?.trim().toLowerCase() || '';
  const page = Math.max(1, Math.trunc(Number(query.page) || 1));
  const limit = Math.min(Math.max(1, Math.trunc(Number(query.limit) || 25)), 100);

  const dbFilter: Record<string, unknown> = {};
  if (tenantId && Types.ObjectId.isValid(tenantId)) {
    dbFilter.tenantId = new Types.ObjectId(tenantId);
  }

  const [dbRows, remote] = await Promise.all([
    tenantId && !Types.ObjectId.isValid(tenantId)
      ? Promise.resolve([])
      : Payment.find(dbFilter)
          .sort({ createdAt: -1 })
          .limit(500)
          .populate('tenantId', 'name contact')
          .populate('subscriptionId', 'planSnapshot')
          .lean(),
    fetchRemoteRazorpayPayments(tenantId),
  ]);

  const seenGatewayIds = new Set<string>();
  const merged: UnifiedPaymentItem[] = [];

  for (const row of dbRows) {
    if (row.gatewayPaymentId) seenGatewayIds.add(row.gatewayPaymentId);
    const tenant = row.tenantId && typeof row.tenantId === 'object' ? (row.tenantId as unknown as { _id?: Types.ObjectId; name?: string; contact?: { phone?: string } }) : null;
    const sub = row.subscriptionId && typeof row.subscriptionId === 'object' ? (row.subscriptionId as unknown as { planSnapshot?: { name?: string; interval?: string } }) : null;
    const gw: PaymentSource = row.gateway === 'razorpay' ? 'razorpay' : row.gateway === 'stripe' ? 'stripe' : 'manual';

    merged.push({
      id: row.gatewayPaymentId || row._id.toString(),
      orderId: row.gatewayOrderId || null,
      source: gw,
      checkoutMode: gw === 'manual' ? 'manual' : 'external',
      tenantId: tenant?._id ? tenant._id.toString() : null,
      tenantName: tenant?.name || null,
      customerName: null,
      customerEmail: null,
      customerPhone: tenant?.contact?.phone || null,
      planId: null,
      planName: sub?.planSnapshot?.name || null,
      interval: sub?.planSnapshot?.interval || null,
      amountInPaise: row.amountInPaise ?? 0,
      currency: (row.currency || 'INR').toUpperCase(),
      status: normalizeStatus(row.status),
      method: gw,
      description: row.note || null,
      errorDescription: null,
      dateIso: new Date(row.paidAt || row.createdAt).toISOString(),
    });
  }

  for (const rp of remote.items) {
    if (seenGatewayIds.has(rp.id)) continue;
    merged.push(rp);
  }

  merged.sort((a, b) => new Date(b.dateIso).getTime() - new Date(a.dateIso).getTime());

  // Compute summary over all unfiltered (or tenant-scoped) merged items before status/search narrowing
  const summary = {
    totalCount: merged.length,
    paidCount: 0,
    failedCount: 0,
    pendingCount: 0,
    refundedCount: 0,
    totalRevenuePaise: 0,
  };
  for (const item of merged) {
    if (item.status === 'paid' || item.status === 'authorized') {
      summary.paidCount += 1;
      summary.totalRevenuePaise += item.amountInPaise;
    } else if (item.status === 'failed') {
      summary.failedCount += 1;
    } else if (item.status === 'refunded') {
      summary.refundedCount += 1;
    } else {
      summary.pendingCount += 1;
    }
  }

  let filtered = merged;
  if (statusFilter && statusFilter !== 'all') {
    filtered = filtered.filter((item) => {
      if (statusFilter === 'paid') return item.status === 'paid' || item.status === 'authorized';
      return item.status === statusFilter;
    });
  }
  if (sourceFilter && sourceFilter !== 'all') {
    filtered = filtered.filter((item) => item.source === sourceFilter);
  }
  if (search) {
    filtered = filtered.filter((item) =>
      [
        item.id,
        item.orderId,
        item.tenantName,
        item.customerName,
        item.customerEmail,
        item.customerPhone,
        item.planName,
        item.description,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(search)
    );
  }

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * limit;
  const items = filtered.slice(start, start + limit);

  return {
    items,
    summary,
    warning: remote.warning,
    meta: { page: safePage, limit, total, totalPages },
  };
}
