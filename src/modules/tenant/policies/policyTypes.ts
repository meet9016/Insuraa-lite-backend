/**
 * A policy's insurance type in the Insurance Type Master (policy.insuranceTypeCode).
 *
 * policy.type stays the form type (Health, Life, Motor, Home, Travel, Commercial, Other: which
 * fields the policy has); insuranceTypeCode is the master type, which for most types is the same
 * code, and for types built on the Other form (e.g. Personal Accident) is recognised by the
 * category (details.policy_category). The sub-type is the master type's sub-type field in
 * policy.details (e.g. Health: details.health_cover_type), unchanged from before.
 *
 * ensurePolicyTypeCodes(): fills insuranceTypeCode on policies saved before the master existed,
 * once per company per server run (only missing values are set; nothing else changes).
 */
import { ApiError } from '../../../core/http/apiError.js';
import { getTenantId } from '../../../core/context/requestContext.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { listTypes, matchInsuranceType } from '../../platform/masters/masters.match.js';

/** The master type code for a policy: the one sent (checked), else worked out from type and details. */
export const resolveTypeCode = async (type: string, details: Record<string, unknown> | null | undefined, code?: string | null): Promise<string> => {
  const types = await listTypes(false);
  if (code) {
    const t = types.find((x) => x.code === code);
    if (!t || !t.active) throw ApiError.badRequest('Unknown or inactive insurance type.', 'INSURANCE_TYPE_UNKNOWN');
    if (t.formType !== type) throw ApiError.badRequest(`${t.name} policies use the ${t.formType} form, not ${type}.`, 'INSURANCE_TYPE_MISMATCH');
    return t.code;
  }
  const m = await matchInsuranceType({ formType: type, details }, types.filter((t) => t.active));
  return m.typeCode ?? type;
};

const filled = new Set<string>();
export const ensurePolicyTypeCodes = async () => {
  const tenant = getTenantId()?.toString();
  if (!tenant || filled.has(tenant)) return;
  const { Policy } = tenantModels();
  const missing: Record<string, unknown> = { $or: [{ insuranceTypeCode: null }, { insuranceTypeCode: { $exists: false } }] };
  if (await Policy.exists(missing)) {
    const types = await listTypes(false);
    for (const t of types.filter((x) => x.formType === 'Other' && x.category)) {
      await Policy.updateMany({ ...missing, type: 'Other', 'details.policy_category': t.category }, { $set: { insuranceTypeCode: t.code } });
    }
    for (const type of ['Health', 'Life', 'Motor', 'Home', 'Travel', 'Commercial', 'Other']) {
      await Policy.updateMany({ ...missing, type } as Record<string, unknown>, { $set: { insuranceTypeCode: type } });
    }
  }
  filled.add(tenant);
};
