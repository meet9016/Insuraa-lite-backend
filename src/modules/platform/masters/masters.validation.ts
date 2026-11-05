/**
 * Request schemas for the platform masters (Super Admin) and the company's insurer list.
 */
import { z } from 'zod';
import { FORM_TYPES, INSURER_CATEGORIES } from './masters.model.js';

const code = z.string().trim().regex(/^[A-Za-z0-9_-]{2,40}$/, 'Use 2–40 letters, digits, _ or -');
const name = (max: number) => z.string().trim().min(2, 'Enter at least 2 characters').max(max);
const objectId = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid id');
const aliases = z.array(z.string().trim().min(2).max(160)).max(40);

export const groupSchema = z.object({ code, name: name(80), active: z.boolean().optional() }).strict();
export const groupUpdateSchema = groupSchema.partial().omit({ code: true }).strict();

export const insurerSchema = z
  .object({
    code,
    displayName: name(120),
    legalName: name(160),
    category: z.enum(INSURER_CATEGORIES),
    groupId: objectId.nullable().optional(),
    aliases: aliases.optional(),
    active: z.boolean().optional(),
  })
  .strict();
export const insurerUpdateSchema = insurerSchema.partial().omit({ code: true }).strict();

const subType = z.object({ code: z.string().trim().min(1).max(60), name: name(80), aliases: z.array(z.string().trim().min(1).max(80)).max(20).default([]), active: z.boolean().default(true) }).strict();
export const typeSchema = z
  .object({
    code,
    name: name(80),
    description: z.string().trim().max(300).nullable().optional(),
    formType: z.enum(FORM_TYPES),
    category: z.string().trim().max(60).nullable().optional(),
    subTypeField: z.string().trim().regex(/^[a-z_]{2,60}$/).nullable().optional(),
    aliases: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
    active: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(1000).optional(),
    subTypes: z.array(subType).max(50).optional(),
  })
  .strict()
  .refine((t) => !t.subTypes || new Set(t.subTypes.map((s) => s.code.toLowerCase())).size === t.subTypes.length, { message: 'Sub-type codes must be unique.', path: ['subTypes'] });
export const typeUpdateSchema = z
  .object({
    name: name(80).optional(),
    description: z.string().trim().max(300).nullable().optional(),
    category: z.string().trim().max(60).nullable().optional(),
    subTypeField: z.string().trim().regex(/^[a-z_]{2,60}$/).nullable().optional(),
    aliases: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
    active: z.boolean().optional(),
    sortOrder: z.number().int().min(0).max(1000).optional(),
    subTypes: z.array(subType).max(50).optional(),
  })
  .strict()
  .refine((t) => !t.subTypes || new Set(t.subTypes.map((s) => s.code.toLowerCase())).size === t.subTypes.length, { message: 'Sub-type codes must be unique.', path: ['subTypes'] });

export const matchInsurerSchema = z.object({ name: z.string().trim().min(1).max(200) }).strict();
