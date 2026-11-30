/**
 * Super Admin emails — Pattern F: practical and information-dense. White hero with a "Super Admin"
 * label, an icon and a status pill, one action, then the facts. No decorative graphics.
 */
import { defineTemplates } from './types.js';

export const platformTemplates = defineTemplates({
  provisioning_failed: {
    group: 'platform',
    description: 'A provisioning job stopped and needs a Super Admin to review it.',
    required: ['organizationName', 'step', 'errorCode', 'link'],
    sample: { organizationName: 'Shree Insurance Services', step: 'createCluster', errorCode: 'ATLAS_TIMEOUT', link: 'https://admin.insuraa.example/provisioning' },
    build: (d) => ({
      subject: `Provisioning needs review: ${d('organizationName')}`,
      preheader: `Step ${d('step')} failed with ${d('errorCode')}.`,
      audience: 'platform',
      hero: {
        surface: 'white',
        tone: 'danger',
        badge: 'Super Admin',
        icon: 'server',
        status: { tone: 'danger', label: 'Needs review' },
        title: 'Provisioning stopped',
        intro: [`The workspace for ${d('organizationName')} could not be created. The job will not continue on its own.`],
        cta: { label: 'Review the job', url: d('link') },
      },
      sections: [
        {
          kicker: '01 / Job details',
          blocks: [{ type: 'details', rows: [['Client', d('organizationName')], ['Failed step', d('step')], ['Error code', d('errorCode')]] }],
        },
      ],
    }),
  },

  capacity_waiting: {
    group: 'platform',
    description: 'No Atlas capacity is available for a new client; its provisioning is waiting.',
    required: ['organizationName', 'link'],
    sample: { organizationName: 'Shree Insurance Services', link: 'https://admin.insuraa.example/provisioning' },
    build: (d) => ({
      subject: `Waiting for capacity: ${d('organizationName')}`,
      preheader: 'No Atlas capacity is available. Nothing paid was created.',
      audience: 'platform',
      hero: {
        surface: 'white',
        tone: 'warning',
        badge: 'Super Admin',
        icon: 'server',
        status: { tone: 'warning', label: 'Waiting for capacity' },
        title: 'A new client is waiting',
        intro: [`No Atlas capacity is available for ${d('organizationName')}, so its workspace cannot be created yet. Nothing paid was created.`],
        cta: { label: 'Open provisioning', url: d('link') },
      },
      sections: [
        {
          kicker: '01 / Options',
          blocks: [
            {
              type: 'steps',
              items: [
                { icon: 'server', title: 'Add capacity', text: 'Register another Atlas organization in the Super Admin panel.' },
                { icon: 'clock', title: 'Or retry later', text: 'The job retries on its own; you can also retry it when capacity is available.' },
              ],
            },
          ],
        },
      ],
    }),
  },

  trial_expired_admin: {
    group: 'platform',
    description: "A client's free trial ended and the company is blocked (retention clock started).",
    required: ['organizationName', 'retentionEndsOn', 'link'],
    sample: { organizationName: 'Shree Insurance Services', retentionEndsOn: '10 Dec 2026', link: 'https://admin.insuraa.example/tenants' },
    build: (d) => ({
      subject: `Trial ended: ${d('organizationName')}`,
      preheader: `The company is blocked; its data is kept until ${d('retentionEndsOn')}.`,
      audience: 'platform',
      hero: {
        surface: 'white',
        tone: 'neutral',
        badge: 'Super Admin',
        icon: 'archive',
        status: { tone: 'neutral', label: 'Blocked' },
        title: `Trial ended: ${d('organizationName')}`,
        intro: ['The free trial has ended and the company is now blocked. Its data is retained.'],
        cta: { label: 'Review client', url: d('link') },
      },
      sections: [
        {
          kicker: '01 / Lifecycle',
          blocks: [
            {
              type: 'timeline',
              items: [
                { label: 'Trial ended', value: 'Company blocked, sessions ended', state: 'done' },
                { label: 'Data retained', value: `Until ${d('retentionEndsOn')}`, state: 'current' },
                { label: 'Cleanup review', value: "Only with a Super Admin's typed confirmation", state: 'next' },
              ],
            },
          ],
        },
      ],
    }),
  },

  cleanup_eligible: {
    group: 'platform',
    description: "A blocked client's retention period is over; it may be cleaned up after review.",
    required: ['organizationName', 'link'],
    sample: { organizationName: 'Shree Insurance Services', link: 'https://admin.insuraa.example/tenants' },
    build: (d) => ({
      subject: `Ready for cleanup review: ${d('organizationName')}`,
      preheader: 'The retention period is over. Deletion still needs your confirmation.',
      audience: 'platform',
      hero: {
        surface: 'white',
        tone: 'warning',
        badge: 'Super Admin',
        icon: 'archive',
        status: { tone: 'warning', label: 'Eligible for cleanup' },
        title: 'Ready for cleanup review',
        intro: [`The retention period for ${d('organizationName')} is over, so the client may now be cleaned up.`],
        cta: { label: 'Review client', url: d('link') },
      },
      sections: [
        {
          blocks: [{ type: 'notice', tone: 'warning', icon: 'lock', title: 'Nothing happens automatically', text: 'The client is deleted only if a Super Admin reviews it and types the confirmation.' }],
        },
      ],
    }),
  },

  smtp_test: {
    group: 'platform',
    description: 'Sample test email to verify SMTP configuration and live delivery.',
    required: [],
    sample: { sentAt: '28 Nov 2026, 1:55 pm IST' },
    build: (_d, _data, ctx) => ({
      subject: 'Insuraa SMTP Test — Delivery Verified',
      preheader: 'This is a sample test email confirming that your Insuraa SMTP configuration is working.',
      audience: 'platform',
      reason: 'You are receiving this test email because a live SMTP delivery test was triggered.',
      hero: {
        surface: 'white',
        tone: 'brand',
        badge: 'SMTP Test',
        icon: 'mail',
        status: { tone: 'brand', label: 'Delivery Active' },
        title: 'SMTP delivery is working',
        intro: [
          'Congratulations! Your Insuraa email configuration is successfully connected and sending emails through your SMTP server.',
        ],
        cta: { label: 'Open Insuraa Dashboard', url: ctx.appUrl },
      },
      sections: [
        {
          kicker: '01 / Configuration details',
          blocks: [
            {
              type: 'details',
              rows: [
                ['Sender', 'contact@insuraa.in'],
                ['Host', 'smtp.hostinger.com'],
                ['Port', '587 (STARTTLS)'],
                ['Status', '250 OK (Accepted)'],
              ],
            },
            {
              type: 'notice',
              tone: 'neutral',
              icon: 'shield',
              title: 'Verification complete',
              text: 'This email was generated as a verification test. If you received this, your outbound mail settings and domain reputation are operational.',
            },
          ],
        },
      ],
    }),
  },
});
