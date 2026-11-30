/**
 * Agency (workspace) emails.
 *   Pattern A — invitations: a tinted hero with the workspace graphic, then an "invitation pass"
 *               (organisation monogram, role, inviter, expiry) and what happens next.
 *   Pattern D — welcome / workspace ready: the welcome animation, the company pass, first steps.
 *   Pattern E — trial and plan status: a status pill, a large number or a timeline, next steps,
 *               reassurance about data. Calm, never alarmist.
 * Optional values (e.g. trialEndsOn) are '' when unknown; empty rows are left out.
 */
import type { Block } from '../design/blocks.js';
import type { Section } from '../design/layout.js';
import { days, defineTemplates, firstName, roleLabel } from './types.js';

const fallback = 'Button not working? Copy this link into your browser:';

const invitationSample = { inviterName: 'Priya Shah', organizationName: 'Shree Insurance Services', role: 'agent', expiresOn: '1 Dec 2026', link: 'https://app.insuraa.example/invite?token=SAMPLE' };

const pass = (d: (k: string) => string): Block => ({
  type: 'pass',
  name: d('organizationName'),
  subtitle: 'Workspace on Insuraa',
  facts: [
    { label: 'Your role', value: roleLabel(d('role')) },
    { label: 'Invited by', value: d('inviterName') },
    { label: 'Expires', value: d('expiresOn') },
  ],
});

const nextSteps = (d: (k: string) => string): Block => ({
  type: 'steps',
  items: [
    { icon: 'check', title: 'Accept the invitation', text: 'Use the button in this email. The link is personal to you.' },
    { icon: 'lock', title: 'Choose a password, or sign in', text: 'New to Insuraa? Pick a password. Already have an account? Sign in with it.' },
    { icon: 'users', title: 'Start working together', text: `You join ${d('organizationName')} with ${roleLabel(d('role')).toLowerCase()} access.` },
  ],
});

/** The onboarding product tour (Pattern D), one feature section per product area. */
const TOUR_INDEX = ['Bring your team in', 'Let Insuraa read your policies', 'Stay ahead of renewals'];

const tour = (link: string, withCta: boolean): Section[] => [
  {
    kicker: '01 / Team',
    title: 'Bring your team in',
    blocks: [],
    feature: {
      tone: 'success',
      media: 'team',
      alt: 'The Insuraa Team page: an invited member joins and becomes active',
      text: ['Invite colleagues and agents in a few clicks. Each person gets the access their role needs, and you can see who has joined.'],
      cta: withCta ? { label: 'Invite your team', url: link } : undefined,
    },
  },
  {
    kicker: '02 / Policies',
    title: 'Let Insuraa read your policies',
    blocks: [],
    feature: {
      tone: 'brand',
      mediaFirst: true,
      media: 'policy',
      alt: 'Uploading a policy PDF: Insuraa reads the insurer, policy number, premium and renewal date',
      text: ['Upload a policy PDF and Insuraa reads the insurer, policy number, premium and renewal date for you.', 'Review the details before saving, or let Insuraa save them automatically.'],
    },
  },
  {
    kicker: '03 / Renewals',
    title: 'Stay ahead of renewals',
    blocks: [],
    feature: {
      tone: 'warning',
      media: 'renewals',
      alt: 'The follow-ups list: a follow-up is marked completed',
      text: ['Your dashboard lists the policies ending in the next 30 days. Schedule follow-ups with your customers and mark each one completed.'],
    },
  },
];

export const workspaceTemplates = defineTemplates({
  invitation: {
    group: 'workspace',
    description: 'Invitation to join an agency (team member, agent login, or the owner of a new client).',
    required: ['inviterName', 'organizationName', 'role', 'expiresOn', 'link'],
    sample: invitationSample,
    build: (d) => ({
      subject: `${d('inviterName')} invited you to join ${d('organizationName')} on Insuraa`,
      preheader: `Join ${d('organizationName')} as ${roleLabel(d('role'))}. The invitation expires on ${d('expiresOn')}.`,
      audience: 'workspace',
      reason: 'You are receiving this email because someone invited this address to an Insuraa workspace.',
      hero: {
        tone: 'brand',
        badge: 'Team invitation',
        eyebrow: 'You are invited',
        title: `Join ${d('organizationName')} on Insuraa`,
        intro: [`${d('inviterName')} has invited you to manage customers, policies and renewals together, as ${roleLabel(d('role'))}.`],
        cta: { label: 'Accept invitation', url: d('link') },
        note: `The invitation expires on ${d('expiresOn')}.`,
        visual: { name: 'workspace', alt: 'An Insuraa workspace with a new team member' },
      },
      sections: [
        { kicker: '01 / Your invitation', blocks: [pass(d)] },
        {
          kicker: '02 / Your new team',
          title: 'Work together in one place',
          blocks: [],
          feature: {
            tone: 'brand',
            mediaFirst: true,
            media: 'team',
            alt: 'The Insuraa Team page: a new member joins and becomes active',
            text: [
              `${d('organizationName')} keeps its customers, policies and renewals in Insuraa.`,
              `Once you accept, you appear on the team with ${roleLabel(d('role')).toLowerCase()} access, ready to work.`,
            ],
          },
        },
        {
          kicker: '03 / What happens next',
          blocks: [
            nextSteps(d),
            { type: 'divider' },
            { type: 'paragraph', muted: true, text: 'Not expecting this invitation? You can ignore this email. Nothing happens until you accept it.' },
            { type: 'linkFallback', label: fallback, url: d('link') },
          ],
        },
      ],
    }),
  },

  invitation_reminder: {
    group: 'workspace',
    description: 'The same invitation sent again (new link; the previous one stops working).',
    required: ['inviterName', 'organizationName', 'role', 'expiresOn', 'link'],
    sample: invitationSample,
    build: (d) => ({
      subject: `Reminder: join ${d('organizationName')} on Insuraa`,
      preheader: `Your invitation to ${d('organizationName')} is still open until ${d('expiresOn')}.`,
      audience: 'workspace',
      reason: 'You are receiving this email because someone invited this address to an Insuraa workspace.',
      hero: {
        tone: 'warning',
        badge: 'Reminder',
        status: { tone: 'warning', label: `Open until ${d('expiresOn')}` },
        title: 'Your invitation is still waiting',
        intro: [`${d('inviterName')} invited you to join ${d('organizationName')} on Insuraa as ${roleLabel(d('role'))}. Accept it before it expires.`],
        cta: { label: 'Accept invitation', url: d('link') },
        note: 'Use this email: links in earlier invitations no longer work.',
        visual: { name: 'workspace', alt: 'An Insuraa workspace with a new team member' },
      },
      sections: [
        {
          kicker: '01 / Your invitation',
          blocks: [pass(d), { type: 'paragraph', muted: true, text: 'Not expecting this invitation? You can ignore this email.' }, { type: 'linkFallback', label: fallback, url: d('link') }],
        },
      ],
    }),
  },

  registration_completed: {
    group: 'workspace',
    description: 'Welcome after a company registration is completed (workspace being prepared, or ready).',
    required: ['name', 'organizationName', 'provisioned', 'link'],
    sample: { name: 'Priya Shah', organizationName: 'Shree Insurance Services', provisioned: 'yes', trialEndsOn: '', link: 'https://app.insuraa.example/login' },
    build: (d) => {
      const preparing = d('provisioned') === 'yes';
      return {
        subject: preparing ? `Welcome to Insuraa: we are preparing ${d('organizationName')}` : `Welcome to Insuraa: ${d('organizationName')} is ready`,
        preheader: preparing ? 'Your company is registered. We will email you as soon as your workspace is ready.' : 'Your company is registered and your free trial has started.',
        audience: 'workspace',
        hero: {
          tone: 'success',
          badge: 'Welcome',
          eyebrow: 'Welcome to Insuraa',
          title: `Welcome aboard, ${firstName(d('name'))}`,
          intro: [
            preparing
              ? `${d('organizationName')} is registered. We are now setting up its own private workspace; this usually takes a few minutes.`
              : `${d('organizationName')} is registered and your free trial has started.`,
          ],
          blocks: [{ type: 'index', items: TOUR_INDEX }],
          cta: { label: preparing ? 'Go to Insuraa' : 'Open your workspace', url: d('link') },
          note: preparing ? 'We will email you the moment your workspace is ready.' : undefined,
          visual: { name: 'welcome', alt: 'The Insuraa mark' },
        },
        sections: [
          ...tour(d('link'), !preparing),
          {
            kicker: '04 / Your company',
            blocks: [
              {
                type: 'pass',
                name: d('organizationName'),
                subtitle: 'Registered on Insuraa',
                facts: [
                  { label: 'Owner', value: d('name') },
                  { label: 'Workspace', value: preparing ? 'Being prepared' : 'Ready' },
                  { label: 'Free trial ends', value: d('trialEndsOn') },
                ],
              },
            ],
          },
        ],
      };
    },
  },

  workspace_ready: {
    group: 'workspace',
    description: 'The dedicated workspace finished provisioning; the free trial starts.',
    required: ['organizationName', 'link'],
    sample: { organizationName: 'Shree Insurance Services', trialEndsOn: '1 Dec 2026', link: 'https://app.insuraa.example/login' },
    build: (d) => ({
      subject: 'Your Insuraa workspace is ready',
      preheader: `${d('organizationName')} is set up and your free trial has started.`,
      audience: 'workspace',
      hero: {
        tone: 'success',
        badge: 'Workspace ready',
        status: { tone: 'success', label: 'Ready to use' },
        title: 'Your workspace is ready',
        intro: [`The dedicated Insuraa workspace for ${d('organizationName')} is set up and your free trial has started. Here is where to begin:`],
        blocks: [{ type: 'index', items: TOUR_INDEX }],
        cta: { label: 'Open your workspace', url: d('link') },
        visual: { name: 'welcome', alt: 'The Insuraa mark' },
      },
      sections: [
        ...tour(d('link'), true),
        {
          kicker: '04 / Your workspace',
          blocks: [
            {
              type: 'facts',
              items: [
                { label: 'Workspace', value: d('organizationName') },
                { label: 'Status', value: 'Active' },
                { label: 'Free trial ends', value: d('trialEndsOn') },
              ],
            },
          ],
        },
      ],
    }),
  },

  trial_reminder: {
    group: 'workspace',
    description: 'Sent to company owners and admins a few days before the free trial ends.',
    required: ['organizationName', 'daysLeft', 'contact', 'link'],
    sample: { organizationName: 'Shree Insurance Services', daysLeft: 2, trialEndsOn: '26 Nov 2026', contact: 'support@insuraa.example', link: 'https://app.insuraa.example' },
    build: (d) => ({
      subject: `Your Insuraa free trial ends in ${days(d('daysLeft'))}`,
      preheader: `Choose a plan to keep ${d('organizationName')} running without interruption.`,
      audience: 'workspace',
      hero: {
        tone: 'warning',
        badge: 'Free trial',
        status: { tone: 'warning', label: d('trialEndsOn') ? `Ends ${d('trialEndsOn')}` : 'Ending soon' },
        title: `Your free trial ends in ${days(d('daysLeft'))}`,
        intro: [`When the trial for ${d('organizationName')} ends, access is paused for everyone in your company. Choose a plan now and nothing changes for your team.`],
        cta: { label: 'Open Insuraa', url: d('link') },
      },
      sections: [
        {
          kicker: '01 / Your trial',
          blocks: [
            { type: 'stat', value: d('daysLeft'), label: Number(d('daysLeft')) === 1 ? 'day left in your free trial' : 'days left in your free trial', tone: 'warning' },
            {
              type: 'timeline',
              items: [
                { label: 'Free trial active', value: 'Today', state: 'done' },
                { label: 'Trial ends', value: d('trialEndsOn') || `In ${days(d('daysLeft'))}`, state: 'current' },
                { label: 'Access pauses', value: 'Unless a plan is chosen', state: 'next' },
              ],
            },
          ],
        },
        {
          kicker: '02 / Keep going',
          blocks: [
            { type: 'paragraph', text: `To continue without interruption, contact ${d('contact')} to choose a plan.` },
            { type: 'notice', tone: 'success', icon: 'shield', title: 'Your data is not deleted when the trial ends', text: 'It is kept for a limited retention period so you can continue on a plan. The email you receive when the trial ends gives the exact date.' },
          ],
        },
      ],
    }),
  },

  trial_expired: {
    group: 'workspace',
    description: 'Sent to company owners and admins when the free trial ended and the company is blocked.',
    required: ['organizationName', 'retentionEndsOn', 'contact'],
    sample: { organizationName: 'Shree Insurance Services', retentionEndsOn: '10 Dec 2026', contact: 'support@insuraa.example' },
    build: (d) => ({
      subject: 'Your Insuraa free trial has ended',
      preheader: `Access is paused. Your data is kept until ${d('retentionEndsOn')}.`,
      audience: 'workspace',
      hero: {
        tone: 'neutral',
        icon: 'pause',
        status: { tone: 'neutral', label: 'Access paused' },
        title: 'Your free trial has ended',
        intro: [`The free trial for ${d('organizationName')} has ended, so access to Insuraa is paused for everyone in your company.`],
      },
      sections: [
        {
          kicker: '01 / What happens now',
          blocks: [
            {
              type: 'timeline',
              items: [
                { label: 'Free trial ended', value: 'Access paused for your team', state: 'done' },
                { label: 'Your data is kept', value: `Until ${d('retentionEndsOn')}`, state: 'current' },
                { label: 'Continue on a plan', value: 'Everything comes back exactly as you left it', state: 'next' },
              ],
            },
            { type: 'notice', tone: 'success', icon: 'shield', title: 'Nothing has been deleted', text: `To continue where you left off, contact ${d('contact')}.` },
          ],
        },
      ],
    }),
  },

  subscription_past_due: {
    group: 'workspace',
    description: 'A paid plan period ended: the company keeps working during the grace period.',
    required: ['organizationName', 'periodEndedOn', 'graceEndsOn', 'contact', 'link'],
    sample: { organizationName: 'Shree Insurance Services', periodEndedOn: '24 Nov 2026', graceEndsOn: '1 Dec 2026', contact: 'support@insuraa.example', link: 'https://app.insuraa.example' },
    build: (d) => ({
      subject: 'Your Insuraa plan needs to be renewed',
      preheader: `Everything keeps working until ${d('graceEndsOn')}. Renew to avoid an interruption.`,
      audience: 'workspace',
      hero: {
        tone: 'warning',
        icon: 'calendar',
        status: { tone: 'warning', label: 'Grace period' },
        title: 'Your plan needs to be renewed',
        intro: [`The current plan period for ${d('organizationName')} has ended. Everything keeps working during a short grace period.`],
        cta: { label: 'Open Insuraa', url: d('link') },
      },
      sections: [
        {
          kicker: '01 / Key dates',
          blocks: [
            {
              type: 'timeline',
              items: [
                { label: 'Plan period ended', value: d('periodEndedOn'), state: 'done' },
                { label: 'Grace period', value: 'Everything keeps working', state: 'current' },
                { label: 'Access pauses', value: d('graceEndsOn'), state: 'next' },
              ],
            },
            { type: 'paragraph', text: `To renew, contact ${d('contact')} before ${d('graceEndsOn')}.` },
          ],
        },
      ],
    }),
  },

  subscription_suspended: {
    group: 'workspace',
    description: 'The paid plan expired after the grace period: the company is suspended.',
    required: ['organizationName', 'contact'],
    sample: { organizationName: 'Shree Insurance Services', contact: 'support@insuraa.example' },
    build: (d) => ({
      subject: `Access to ${d('organizationName')} on Insuraa is paused`,
      preheader: 'Your plan has expired. Your data has not been deleted.',
      audience: 'workspace',
      hero: {
        tone: 'danger',
        icon: 'pause',
        status: { tone: 'danger', label: 'Access paused' },
        title: 'Your Insuraa access is paused',
        intro: [`The plan for ${d('organizationName')} has expired and the grace period is over, so access is paused for everyone in your company.`],
      },
      sections: [
        {
          kicker: '01 / Get back in',
          blocks: [
            { type: 'notice', tone: 'success', icon: 'shield', title: 'Your data is safe', text: 'Nothing has been deleted. Renew your plan and everything is available again.' },
            { type: 'paragraph', text: `To renew, contact ${d('contact')}.` },
          ],
        },
      ],
    }),
  },
});
