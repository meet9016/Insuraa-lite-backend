/**
 * EmailDelivery model (platform collection `emaildeliveries`): one row per attempt to send an
 * email, for status and retries. Stores the template, recipient, related record and outcome,
 * never the body or any link/token. A FAILED invitation email is retried by resending the
 * invitation (which issues a fresh token); trial reminders are retried by the next job run.
 */
import { Schema, model, Types, Model } from 'mongoose';
import { EMAIL_TEMPLATES, EmailTemplate } from './email.templates.js';

export interface IEmailDelivery {
  _id: Types.ObjectId;
  template: EmailTemplate;
  to: string;
  status: 'SENT' | 'FAILED' | 'SKIPPED';
  transport: string;
  relatedType?: string | null;
  relatedId?: string | null;
  errorCode?: string | null;
  createdAt: Date;
}

const emailDeliverySchema = new Schema<IEmailDelivery>(
  {
    template: { type: String, enum: EMAIL_TEMPLATES, required: true },
    to: { type: String, required: true, lowercase: true, trim: true, maxlength: 254 },
    status: { type: String, enum: ['SENT', 'FAILED', 'SKIPPED'], required: true },
    transport: { type: String, required: true },
    relatedType: { type: String, default: null },
    relatedId: { type: String, default: null },
    errorCode: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, strict: 'throw' }
);

emailDeliverySchema.index({ relatedType: 1, relatedId: 1, createdAt: -1 });
emailDeliverySchema.index({ status: 1, createdAt: -1 });

export const EmailDelivery: Model<IEmailDelivery> = model<IEmailDelivery>('EmailDelivery', emailDeliverySchema);
