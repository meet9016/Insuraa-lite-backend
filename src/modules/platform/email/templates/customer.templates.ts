/**
 * Emails of the Insuraa Customer app, in the customer's language (en, hi, gu): `data.language`
 * picks it, English when missing; the layout's footer follows. Each template has its words per
 * language (a small dictionary) and ONE composition, so all languages share the same design.
 *   invitation          Pattern A (policies graphic, agency pass, invitation code, how to join)
 *   OTP / reset code    Pattern B (white, centred, the code is the visual)
 *   password changed    Pattern C (security notice + "was this not you?")
 *   activated / linked  Pattern D (welcome animation / policies graphic, what you can do)
 *
 * Content rules: no document names, policy numbers, amounts or other personal details; only the
 * agency name, a code, and a link built from configuration (never from request headers).
 * The Gujarati and Hindi texts need a native-speaker review before production (roadmap Q23).
 */
import type { EmailContent, EmailLanguage } from '../design/layout.js';
import { defineTemplates, EmailData, firstName, TemplateDef } from './types.js';

type D = (k: string) => string;
type Build = (d: D, w: Record<string, string>) => Omit<EmailContent, 'audience' | 'language'>;

const langOf = (data: EmailData): EmailLanguage => (data.language === 'gu' || data.language === 'hi' ? data.language : 'en');

/** A customer template: words per language (functions of the data), one composition. */
const customer = (def: { description: string; required: string[]; sample: EmailData; words: Record<EmailLanguage, (d: D) => Record<string, string>>; build: Build }): TemplateDef => ({
  group: 'customer',
  description: def.description,
  required: def.required,
  sample: def.sample,
  build: (d, data) => {
    const language = langOf(data);
    return { ...def.build(d, def.words[language](d)), audience: 'customer', language };
  },
});

const COMMON: Record<EmailLanguage, Record<string, string>> = {
  en: { brand: 'Insuraa Customer', fallback: 'Button not working? Copy this link into your browser:', expires: 'Expires in 10 minutes' },
  hi: { brand: 'Insuraa Customer', fallback: 'बटन काम नहीं कर रहा? यह लिंक अपने ब्राउज़र में कॉपी करें:', expires: '10 मिनट में समाप्त' },
  gu: { brand: 'Insuraa Customer', fallback: 'બટન કામ નથી કરતું? આ લિંક તમારા બ્રાઉઝરમાં કૉપિ કરો:', expires: '10 મિનિટમાં સમાપ્ત' },
};

export const customerTemplates = defineTemplates({
  customer_invitation: customer({
    description: 'An agency invites its customer to the Insuraa Customer app (link + invitation code).',
    required: ['agencyName', 'code', 'expiresOn', 'link'],
    sample: { language: 'en', agencyName: 'Shree Insurance Services', code: 'K7Q-4MZ-9TP', expiresOn: '27 Nov 2026', link: 'https://app.insuraa.example/app-invite/SAMPLE' },
    words: {
      en: (d) => ({
        ...COMMON.en,
        subject: `${d('agencyName')} invited you to the Insuraa Customer app`,
        preheader: `View your policies and documents from ${d('agencyName')} in one secure app.`,
        eyebrow: 'You are invited',
        title: `${d('agencyName')} invited you to Insuraa`,
        intro: `${d('agencyName')} has invited you to view your insurance policies and documents in the Insuraa Customer app.`,
        cta: 'Open the invitation',
        note: `The invitation expires on ${d('expiresOn')}.`,
        k1: '01 / Your invitation',
        subtitle: 'Your insurance agency',
        expiresLabel: 'Invitation expires',
        code: 'Invitation code',
        fK: '02 / Your policies',
        fT: 'Your insurance, in your pocket',
        f1: `See every policy from ${d('agencyName')}, check renewal dates and open your documents whenever you need them.`,
        f2: 'Free, secure, and only for you.',
        k2: '03 / How to join',
        s1: 'Open the invitation on your phone',
        s1t: 'Tap the button above, or enter the invitation code in the app.',
        s2: 'Confirm it is you',
        s2t: 'The app sends a one-time code to this email address.',
        s3: 'See your policies',
        s3t: 'Your policies and documents from this agency appear in the app.',
        ignore: 'Not expecting this? You can ignore this email.',
      }),
      hi: (d) => ({
        ...COMMON.hi,
        subject: `${d('agencyName')} ने आपको Insuraa Customer ऐप में आमंत्रित किया है`,
        preheader: `${d('agencyName')} की आपकी पॉलिसियाँ और दस्तावेज़ एक सुरक्षित ऐप में देखें।`,
        eyebrow: 'आपको आमंत्रण मिला है',
        title: `${d('agencyName')} ने आपको Insuraa पर आमंत्रित किया है`,
        intro: `${d('agencyName')} ने आपको Insuraa Customer ऐप में अपनी बीमा पॉलिसियाँ और दस्तावेज़ देखने के लिए आमंत्रित किया है।`,
        cta: 'आमंत्रण खोलें',
        note: `यह आमंत्रण ${d('expiresOn')} को समाप्त हो जाएगा।`,
        k1: '01 / आपका आमंत्रण',
        subtitle: 'आपकी बीमा एजेंसी',
        expiresLabel: 'आमंत्रण की समाप्ति',
        code: 'आमंत्रण कोड',
        fK: '02 / आपकी पॉलिसियाँ',
        fT: 'आपका बीमा, आपकी जेब में',
        f1: `${d('agencyName')} की हर पॉलिसी देखें, नवीनीकरण तिथियाँ जाँचें और जब चाहें अपने दस्तावेज़ खोलें।`,
        f2: 'मुफ़्त, सुरक्षित और सिर्फ़ आपके लिए।',
        k2: '03 / कैसे जुड़ें',
        s1: 'अपने फ़ोन पर आमंत्रण खोलें',
        s1t: 'ऊपर दिया गया बटन दबाएँ, या ऐप में आमंत्रण कोड डालें।',
        s2: 'पुष्टि करें कि यह आप हैं',
        s2t: 'ऐप इसी ईमेल पते पर एक वन-टाइम कोड भेजेगा।',
        s3: 'अपनी पॉलिसियाँ देखें',
        s3t: 'इस एजेंसी की आपकी पॉलिसियाँ और दस्तावेज़ ऐप में दिखेंगे।',
        ignore: 'अगर आपको इसकी उम्मीद नहीं थी, तो इस ईमेल को अनदेखा करें।',
      }),
      gu: (d) => ({
        ...COMMON.gu,
        subject: `${d('agencyName')} એ તમને Insuraa Customer એપમાં આમંત્રિત કર્યા છે`,
        preheader: `${d('agencyName')} ની તમારી પૉલિસીઓ અને દસ્તાવેજો એક સુરક્ષિત એપમાં જુઓ.`,
        eyebrow: 'તમને આમંત્રણ મળ્યું છે',
        title: `${d('agencyName')} એ તમને Insuraa પર આમંત્રિત કર્યા છે`,
        intro: `${d('agencyName')} એ તમને Insuraa Customer એપમાં તમારી વીમા પૉલિસીઓ અને દસ્તાવેજો જોવા માટે આમંત્રિત કર્યા છે.`,
        cta: 'આમંત્રણ ખોલો',
        note: `આ આમંત્રણ ${d('expiresOn')} ના રોજ સમાપ્ત થશે.`,
        k1: '01 / તમારું આમંત્રણ',
        subtitle: 'તમારી વીમા એજન્સી',
        expiresLabel: 'આમંત્રણ સમાપ્તિ',
        code: 'આમંત્રણ કોડ',
        fK: '02 / તમારી પૉલિસીઓ',
        fT: 'તમારો વીમો, તમારા ખિસ્સામાં',
        f1: `${d('agencyName')} ની દરેક પૉલિસી જુઓ, રિન્યુઅલ તારીખો તપાસો અને જ્યારે જોઈએ ત્યારે તમારા દસ્તાવેજો ખોલો.`,
        f2: 'મફત, સુરક્ષિત અને ફક્ત તમારા માટે.',
        k2: '03 / કેવી રીતે જોડાવું',
        s1: 'તમારા ફોનમાં આમંત્રણ ખોલો',
        s1t: 'ઉપરનું બટન દબાવો, અથવા એપમાં આમંત્રણ કોડ દાખલ કરો.',
        s2: 'ખાતરી કરો કે આ તમે છો',
        s2t: 'એપ આ જ ઈમેલ સરનામે એક વન-ટાઇમ કોડ મોકલશે.',
        s3: 'તમારી પૉલિસીઓ જુઓ',
        s3t: 'આ એજન્સીની તમારી પૉલિસીઓ અને દસ્તાવેજો એપમાં દેખાશે.',
        ignore: 'જો તમે આની અપેક્ષા ન રાખી હોય, તો આ ઈમેલને અવગણો.',
      }),
    },
    build: (d, w) => ({
      subject: w.subject,
      preheader: w.preheader,
      hero: {
        tone: 'brand',
        badge: w.brand,
        eyebrow: w.eyebrow,
        title: w.title,
        intro: [w.intro],
        cta: { label: w.cta, url: d('link') },
        note: w.note,
        visual: { name: 'policies', alt: 'Insurance policy documents' },
      },
      sections: [
        {
          kicker: w.k1,
          blocks: [
            { type: 'pass', name: d('agencyName'), subtitle: w.subtitle, facts: [{ label: w.expiresLabel, value: d('expiresOn') }] },
            { type: 'code', label: w.code, value: d('code') },
          ],
        },
        {
          kicker: w.fK,
          title: w.fT,
          blocks: [],
          feature: { tone: 'brand', mediaFirst: true, media: 'customer', alt: 'The Insuraa Customer app showing policies', text: [w.f1, w.f2] },
        },
        {
          kicker: w.k2,
          blocks: [
            {
              type: 'steps',
              items: [
                { icon: 'phone', title: w.s1, text: w.s1t },
                { icon: 'shield', title: w.s2, text: w.s2t },
                { icon: 'doc', title: w.s3, text: w.s3t },
              ],
            },
            { type: 'divider' },
            { type: 'paragraph', muted: true, text: w.ignore },
            { type: 'linkFallback', label: w.fallback, url: d('link') },
          ],
        },
      ],
    }),
  }),

  customer_otp: customer({
    description: 'One-time code to accept an invitation in the customer app (valid 10 minutes).',
    required: ['otp'],
    sample: { language: 'en', otp: '482913', agencyName: 'Shree Insurance Services' },
    words: {
      en: (d) => ({
        ...COMMON.en,
        subject: 'Your Insuraa verification code',
        preheader: "Use this code to confirm it's you. It expires in 10 minutes.",
        eyebrow: 'Verification code',
        title: 'Your verification code',
        intro: d('agencyName') ? `Enter this code in the Insuraa Customer app to accept the invitation from ${d('agencyName')}.` : "Enter this code in the Insuraa Customer app to confirm it's you.",
        warnT: 'Never share this code',
        warn: 'Nobody from Insuraa or your agency will ever ask you for it, not even your agent.',
      }),
      hi: (d) => ({
        ...COMMON.hi,
        subject: 'आपका Insuraa सत्यापन कोड',
        preheader: 'पुष्टि के लिए यह कोड उपयोग करें। यह 10 मिनट में समाप्त हो जाएगा।',
        eyebrow: 'सत्यापन कोड',
        title: 'आपका सत्यापन कोड',
        intro: d('agencyName') ? `${d('agencyName')} का आमंत्रण स्वीकार करने के लिए यह कोड Insuraa Customer ऐप में डालें।` : 'अपनी पहचान की पुष्टि के लिए यह कोड Insuraa Customer ऐप में डालें।',
        warnT: 'यह कोड किसी के साथ साझा न करें',
        warn: 'Insuraa या आपकी एजेंसी से कोई भी यह कोड कभी नहीं माँगेगा, आपका एजेंट भी नहीं।',
      }),
      gu: (d) => ({
        ...COMMON.gu,
        subject: 'તમારો Insuraa ચકાસણી કોડ',
        preheader: 'ખાતરી માટે આ કોડનો ઉપયોગ કરો. તે 10 મિનિટમાં સમાપ્ત થશે.',
        eyebrow: 'ચકાસણી કોડ',
        title: 'તમારો ચકાસણી કોડ',
        intro: d('agencyName') ? `${d('agencyName')} નું આમંત્રણ સ્વીકારવા માટે આ કોડ Insuraa Customer એપમાં દાખલ કરો.` : 'તમારી ઓળખની ખાતરી માટે આ કોડ Insuraa Customer એપમાં દાખલ કરો.',
        warnT: 'આ કોડ કોઈની સાથે શેર કરશો નહીં',
        warn: 'Insuraa કે તમારી એજન્સીમાંથી કોઈ પણ આ કોડ ક્યારેય નહીં માંગે, તમારો એજન્ટ પણ નહીં.',
      }),
    },
    build: (d, w) => ({
      subject: w.subject,
      preheader: w.preheader,
      hero: { surface: 'white', tone: 'brand', align: 'center', icon: 'shield', eyebrow: w.eyebrow, title: w.title, intro: [w.intro], blocks: [{ type: 'otp', code: d('otp'), caption: w.expires }] },
      sections: [{ blocks: [{ type: 'notice', tone: 'danger', icon: 'lock', title: w.warnT, text: w.warn }] }],
    }),
  }),

  customer_password_reset_otp: customer({
    description: 'Forgot password in the customer app: one-time code (valid 10 minutes).',
    required: ['otp'],
    sample: { language: 'en', otp: '730154' },
    words: {
      en: () => ({
        ...COMMON.en,
        subject: 'Reset your Insuraa Customer password',
        preheader: 'Your password reset code. It expires in 10 minutes.',
        eyebrow: 'Password reset',
        title: 'Reset your password',
        intro: 'Someone asked to reset the password of your Insuraa Customer account. Enter this code in the app to choose a new password.',
        warnT: "Didn't ask for this?",
        warn: 'Ignore this email. Your password stays the same.',
      }),
      hi: () => ({
        ...COMMON.hi,
        subject: 'अपना Insuraa Customer पासवर्ड रीसेट करें',
        preheader: 'आपका पासवर्ड रीसेट कोड। यह 10 मिनट में समाप्त हो जाएगा।',
        eyebrow: 'पासवर्ड रीसेट',
        title: 'अपना पासवर्ड रीसेट करें',
        intro: 'किसी ने आपके Insuraa Customer खाते का पासवर्ड रीसेट करने का अनुरोध किया है। नया पासवर्ड चुनने के लिए ऐप में यह कोड डालें।',
        warnT: 'यह अनुरोध आपने नहीं किया?',
        warn: 'इस ईमेल को अनदेखा करें; आपका पासवर्ड नहीं बदलेगा।',
      }),
      gu: () => ({
        ...COMMON.gu,
        subject: 'તમારો Insuraa Customer પાસવર્ડ રીસેટ કરો',
        preheader: 'તમારો પાસવર્ડ રીસેટ કોડ. તે 10 મિનિટમાં સમાપ્ત થશે.',
        eyebrow: 'પાસવર્ડ રીસેટ',
        title: 'તમારો પાસવર્ડ રીસેટ કરો',
        intro: 'કોઈએ તમારા Insuraa Customer એકાઉન્ટનો પાસવર્ડ રીસેટ કરવાની વિનંતી કરી છે. નવો પાસવર્ડ પસંદ કરવા માટે એપમાં આ કોડ દાખલ કરો.',
        warnT: 'આ વિનંતી તમે નથી કરી?',
        warn: 'આ ઈમેલને અવગણો; તમારો પાસવર્ડ બદલાશે નહીં.',
      }),
    },
    build: (d, w) => ({
      subject: w.subject,
      preheader: w.preheader,
      hero: { surface: 'white', tone: 'brand', align: 'center', icon: 'key', eyebrow: w.eyebrow, title: w.title, intro: [w.intro], blocks: [{ type: 'otp', code: d('otp'), caption: w.expires }] },
      sections: [{ blocks: [{ type: 'notice', tone: 'neutral', icon: 'shield', title: w.warnT, text: w.warn }] }],
    }),
  }),

  customer_password_changed: customer({
    description: 'Security notice after a customer password reset (all devices signed out) or a change in the app (scope "others": that device stays).',
    required: ['changedAt'],
    sample: { language: 'en', changedAt: '24 Nov 2026, 3:15 pm IST' },
    words: {
      en: (d) => ({
        ...COMMON.en,
        subject: 'Your Insuraa Customer password was changed',
        preheader: d('scope') === 'others' ? 'Your password was changed and your other devices were signed out.' : 'Your password was changed and every device was signed out.',
        status: 'Password updated',
        title: 'Your password was changed',
        intro: d('scope') === 'others' ? 'The password of your Insuraa Customer account was just changed. For your safety, every other device was signed out.' : 'The password of your Insuraa Customer account was just changed. For your safety, every device was signed out.',
        changed: 'Changed',
        warnT: 'Was this not you?',
        warn: 'Reset your password in the app straight away and tell your insurance agency.',
      }),
      hi: (d) => ({
        ...COMMON.hi,
        subject: 'आपका Insuraa Customer पासवर्ड बदल दिया गया है',
        preheader: d('scope') === 'others' ? 'आपका पासवर्ड बदल गया है और बाकी सभी डिवाइस से साइन आउट कर दिया गया है।' : 'आपका पासवर्ड बदल गया है और सभी डिवाइस से साइन आउट कर दिया गया है।',
        status: 'पासवर्ड अपडेट हुआ',
        title: 'आपका पासवर्ड बदल दिया गया है',
        intro: d('scope') === 'others' ? 'आपके Insuraa Customer खाते का पासवर्ड अभी बदला गया है। आपकी सुरक्षा के लिए बाकी सभी डिवाइस से साइन आउट कर दिया गया है।' : 'आपके Insuraa Customer खाते का पासवर्ड अभी बदला गया है। आपकी सुरक्षा के लिए सभी डिवाइस से साइन आउट कर दिया गया है।',
        changed: 'बदला गया',
        warnT: 'यह आपने नहीं किया?',
        warn: 'तुरंत ऐप में अपना पासवर्ड रीसेट करें और अपनी बीमा एजेंसी को बताएँ।',
      }),
      gu: (d) => ({
        ...COMMON.gu,
        subject: 'તમારો Insuraa Customer પાસવર્ડ બદલાઈ ગયો છે',
        preheader: d('scope') === 'others' ? 'તમારો પાસવર્ડ બદલાયો છે અને બાકીના બધા ડિવાઇસમાંથી સાઇન આઉટ કરવામાં આવ્યું છે.' : 'તમારો પાસવર્ડ બદલાયો છે અને બધા ડિવાઇસમાંથી સાઇન આઉટ કરવામાં આવ્યું છે.',
        status: 'પાસવર્ડ અપડેટ થયો',
        title: 'તમારો પાસવર્ડ બદલાઈ ગયો છે',
        intro: d('scope') === 'others' ? 'તમારા Insuraa Customer એકાઉન્ટનો પાસવર્ડ હમણાં જ બદલાયો છે. તમારી સુરક્ષા માટે બાકીના બધા ડિવાઇસમાંથી સાઇન આઉટ કરવામાં આવ્યું છે.' : 'તમારા Insuraa Customer એકાઉન્ટનો પાસવર્ડ હમણાં જ બદલાયો છે. તમારી સુરક્ષા માટે બધા ડિવાઇસમાંથી સાઇન આઉટ કરવામાં આવ્યું છે.',
        changed: 'બદલાયો',
        warnT: 'આ તમે નથી કર્યું?',
        warn: 'તરત જ એપમાં તમારો પાસવર્ડ રીસેટ કરો અને તમારી વીમા એજન્સીને જણાવો.',
      }),
    },
    build: (d, w) => ({
      subject: w.subject,
      preheader: w.preheader,
      hero: { surface: 'white', tone: 'success', align: 'center', icon: 'check', status: { tone: 'success', label: w.status }, title: w.title, intro: [w.intro], blocks: [{ type: 'details', rows: [[w.changed, d('changedAt')]] }] },
      sections: [{ tone: 'danger', title: w.warnT, blocks: [{ type: 'paragraph', text: w.warn }] }],
    }),
  }),

  customer_account_activated: customer({
    description: 'Welcome after a customer created their account from an invitation.',
    required: ['name', 'agencyName'],
    sample: { language: 'en', name: 'Rohan Mehta', agencyName: 'Shree Insurance Services' },
    words: {
      en: (d) => ({
        ...COMMON.en,
        subject: 'Welcome to the Insuraa Customer app',
        preheader: `Your account is ready and linked to ${d('agencyName')}.`,
        eyebrow: 'Account activated',
        title: `Welcome, ${firstName(d('name'))}`,
        intro: `Your Insuraa Customer account is ready and linked to ${d('agencyName')}.`,
        note: 'Sign in to the app with this email address and the password you chose.',
        fK: '01 / Your app',
        fT: 'Everything in one place',
        f1: `Your policies from ${d('agencyName')}, their renewal dates and your documents are all in the app.`,
        k1: '02 / What you can do',
        s1: 'See your policies',
        s1t: 'Your policies and their renewal dates, in one place.',
        s2: 'Keep documents safe',
        s2t: 'Store your insurance documents and open them whenever you need them.',
        s3: 'Stay in touch with your agency',
        s3t: 'Send requests to your agency and follow their progress.',
      }),
      hi: (d) => ({
        ...COMMON.hi,
        subject: 'Insuraa Customer ऐप में आपका स्वागत है',
        preheader: `आपका खाता तैयार है और ${d('agencyName')} से जुड़ गया है।`,
        eyebrow: 'खाता सक्रिय',
        title: `स्वागत है, ${firstName(d('name'))}`,
        intro: `आपका Insuraa Customer खाता तैयार है और ${d('agencyName')} से जुड़ गया है।`,
        note: 'इस ईमेल पते और अपने चुने हुए पासवर्ड से ऐप में साइन इन करें।',
        fK: '01 / आपका ऐप',
        fT: 'सब कुछ एक ही जगह',
        f1: `${d('agencyName')} की आपकी पॉलिसियाँ, उनकी नवीनीकरण तिथियाँ और आपके दस्तावेज़, सब ऐप में हैं।`,
        k1: '02 / आप क्या कर सकते हैं',
        s1: 'अपनी पॉलिसियाँ देखें',
        s1t: 'आपकी पॉलिसियाँ और उनकी नवीनीकरण तिथियाँ, एक ही जगह।',
        s2: 'दस्तावेज़ सुरक्षित रखें',
        s2t: 'अपने बीमा दस्तावेज़ सहेजें और जब चाहें खोलें।',
        s3: 'अपनी एजेंसी से जुड़े रहें',
        s3t: 'अपनी एजेंसी को अनुरोध भेजें और उनकी प्रगति देखें।',
      }),
      gu: (d) => ({
        ...COMMON.gu,
        subject: 'Insuraa Customer એપમાં તમારું સ્વાગત છે',
        preheader: `તમારું એકાઉન્ટ તૈયાર છે અને ${d('agencyName')} સાથે જોડાયેલું છે.`,
        eyebrow: 'એકાઉન્ટ સક્રિય',
        title: `સ્વાગત છે, ${firstName(d('name'))}`,
        intro: `તમારું Insuraa Customer એકાઉન્ટ તૈયાર છે અને ${d('agencyName')} સાથે જોડાયેલું છે.`,
        note: 'આ ઈમેલ સરનામા અને તમે પસંદ કરેલા પાસવર્ડથી એપમાં સાઇન ઇન કરો.',
        fK: '01 / તમારી એપ',
        fT: 'બધું એક જ જગ્યાએ',
        f1: `${d('agencyName')} ની તમારી પૉલિસીઓ, તેમની રિન્યુઅલ તારીખો અને તમારા દસ્તાવેજો, બધું એપમાં છે.`,
        k1: '02 / તમે શું કરી શકો',
        s1: 'તમારી પૉલિસીઓ જુઓ',
        s1t: 'તમારી પૉલિસીઓ અને તેમની રિન્યુઅલ તારીખો, એક જ જગ્યાએ.',
        s2: 'દસ્તાવેજો સુરક્ષિત રાખો',
        s2t: 'તમારા વીમા દસ્તાવેજો સાચવો અને જ્યારે જોઈએ ત્યારે ખોલો.',
        s3: 'તમારી એજન્સી સાથે જોડાયેલા રહો',
        s3t: 'તમારી એજન્સીને વિનંતીઓ મોકલો અને તેની પ્રગતિ જુઓ.',
      }),
    },
    build: (_d, w) => ({
      subject: w.subject,
      preheader: w.preheader,
      hero: { tone: 'success', badge: w.brand, eyebrow: w.eyebrow, title: w.title, intro: [w.intro], note: w.note, visual: { name: 'welcome', alt: 'The Insuraa mark' } },
      sections: [
        { kicker: w.fK, title: w.fT, blocks: [], feature: { tone: 'success', media: 'customer', alt: 'The Insuraa Customer app showing policies', text: [w.f1] } },
        {
          kicker: w.k1,
          blocks: [
            {
              type: 'steps',
              items: [
                { icon: 'doc', title: w.s1, text: w.s1t },
                { icon: 'lock', title: w.s2, text: w.s2t },
                { icon: 'users', title: w.s3, text: w.s3t },
              ],
            },
          ],
        },
      ],
    }),
  }),

  customer_agency_linked: customer({
    description: 'An existing customer account accepted an invitation from another agency.',
    required: ['agencyName'],
    sample: { language: 'en', agencyName: 'Shree Insurance Services' },
    words: {
      en: (d) => ({
        ...COMMON.en,
        subject: `${d('agencyName')} is now linked to your Insuraa account`,
        preheader: `Your policies from ${d('agencyName')} now appear in the Insuraa Customer app.`,
        status: 'Agency linked',
        title: 'A new agency is linked',
        intro: `${d('agencyName')} is now linked to your Insuraa Customer account. Your policies and documents from this agency now appear in the app.`,
        subtitle: 'Now in your Insuraa Customer app',
        fK: '01 / In your app',
        fT: 'Your new policies are ready',
        f1: `Open the Insuraa Customer app to see the policies and documents from ${d('agencyName')}.`,
        warnT: 'Was this not you?',
        warn: 'Contact the agency straight away and change your password in the app.',
      }),
      hi: (d) => ({
        ...COMMON.hi,
        subject: `${d('agencyName')} अब आपके Insuraa खाते से जुड़ गई है`,
        preheader: `${d('agencyName')} की आपकी पॉलिसियाँ अब Insuraa Customer ऐप में दिखेंगी।`,
        status: 'एजेंसी जुड़ी',
        title: 'एक नई एजेंसी जुड़ गई है',
        intro: `${d('agencyName')} अब आपके Insuraa Customer खाते से जुड़ गई है। इस एजेंसी की आपकी पॉलिसियाँ और दस्तावेज़ अब ऐप में दिखेंगे।`,
        subtitle: 'अब आपके Insuraa Customer ऐप में',
        fK: '01 / आपके ऐप में',
        fT: 'आपकी नई पॉलिसियाँ तैयार हैं',
        f1: `${d('agencyName')} की पॉलिसियाँ और दस्तावेज़ देखने के लिए Insuraa Customer ऐप खोलें।`,
        warnT: 'यह आपने नहीं किया?',
        warn: 'तुरंत एजेंसी से संपर्क करें और ऐप में अपना पासवर्ड बदलें।',
      }),
      gu: (d) => ({
        ...COMMON.gu,
        subject: `${d('agencyName')} હવે તમારા Insuraa એકાઉન્ટ સાથે જોડાયેલી છે`,
        preheader: `${d('agencyName')} ની તમારી પૉલિસીઓ હવે Insuraa Customer એપમાં દેખાશે.`,
        status: 'એજન્સી જોડાઈ',
        title: 'એક નવી એજન્સી જોડાઈ છે',
        intro: `${d('agencyName')} હવે તમારા Insuraa Customer એકાઉન્ટ સાથે જોડાયેલી છે. આ એજન્સીની તમારી પૉલિસીઓ અને દસ્તાવેજો હવે એપમાં દેખાશે.`,
        subtitle: 'હવે તમારી Insuraa Customer એપમાં',
        fK: '01 / તમારી એપમાં',
        fT: 'તમારી નવી પૉલિસીઓ તૈયાર છે',
        f1: `${d('agencyName')} ની પૉલિસીઓ અને દસ્તાવેજો જોવા માટે Insuraa Customer એપ ખોલો.`,
        warnT: 'આ તમે નથી કર્યું?',
        warn: 'તરત જ એજન્સીનો સંપર્ક કરો અને એપમાં તમારો પાસવર્ડ બદલો.',
      }),
    },
    build: (d, w) => ({
      subject: w.subject,
      preheader: w.preheader,
      hero: { tone: 'brand', badge: w.brand, status: { tone: 'success', label: w.status }, title: w.title, intro: [w.intro], visual: { name: 'policies', alt: 'Insurance policy documents' } },
      sections: [
        { kicker: w.fK, title: w.fT, blocks: [], feature: { tone: 'brand', mediaFirst: true, media: 'customer', alt: 'The Insuraa Customer app showing policies', text: [w.f1] } },
        {
          blocks: [
            { type: 'pass', name: d('agencyName'), subtitle: w.subtitle, facts: [] },
            { type: 'notice', tone: 'neutral', icon: 'shield', title: w.warnT, text: w.warn },
          ],
        },
      ],
    }),
  }),
});
