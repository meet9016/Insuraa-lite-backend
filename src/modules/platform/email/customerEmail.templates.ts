/**
 * Emails of the Insuraa Customer app, in the customer's language (en, gu, hi). Used by
 * email.templates.ts renderEmail(); `data.language` picks the language (English when missing).
 *
 * Content rules: no document names, policy numbers, amounts or other personal details; only the
 * agency name, a code, and a link built from configuration (never from request headers).
 * The Gujarati and Hindi texts need a native-speaker review before production (roadmap Q23).
 */
export const CUSTOMER_EMAIL_TEMPLATES = ['customer_invitation', 'customer_otp', 'customer_password_reset_otp'] as const;
export type CustomerEmailTemplate = (typeof CUSTOMER_EMAIL_TEMPLATES)[number];
type Lang = 'en' | 'gu' | 'hi';

interface Copy {
  subject: string;
  lines: string[];
  linkLabel?: string;
}

const COPY: Record<CustomerEmailTemplate, Record<Lang, (d: (k: string) => string) => Copy>> = {
  customer_invitation: {
    en: (d) => ({
      subject: `${d('agencyName')} invited you to the Insuraa Customer app`,
      lines: [
        `${d('agencyName')} has invited you to view your insurance policies and documents in the Insuraa Customer app.`,
        `Open the link below on your phone, or enter this invitation code in the app: ${d('code')}`,
        `The invitation expires on ${d('expiresOn')}. To confirm it's you, the app will send a one-time code to this email address. If you weren't expecting this, you can ignore this email.`,
      ],
      linkLabel: 'Open the invitation',
    }),
    hi: (d) => ({
      subject: `${d('agencyName')} ने आपको Insuraa Customer ऐप में आमंत्रित किया है`,
      lines: [
        `${d('agencyName')} ने आपको Insuraa Customer ऐप में अपनी बीमा पॉलिसियाँ और दस्तावेज़ देखने के लिए आमंत्रित किया है।`,
        `अपने फ़ोन पर नीचे दिया गया लिंक खोलें, या ऐप में यह आमंत्रण कोड डालें: ${d('code')}`,
        `यह आमंत्रण ${d('expiresOn')} को समाप्त हो जाएगा। आपकी पहचान की पुष्टि के लिए ऐप इसी ईमेल पते पर एक वन-टाइम कोड भेजेगा। अगर आपको इसकी उम्मीद नहीं थी, तो इस ईमेल को अनदेखा करें।`,
      ],
      linkLabel: 'आमंत्रण खोलें',
    }),
    gu: (d) => ({
      subject: `${d('agencyName')} એ તમને Insuraa Customer એપમાં આમંત્રિત કર્યા છે`,
      lines: [
        `${d('agencyName')} એ તમને Insuraa Customer એપમાં તમારી વીમા પૉલિસીઓ અને દસ્તાવેજો જોવા માટે આમંત્રિત કર્યા છે.`,
        `તમારા ફોનમાં નીચેની લિંક ખોલો, અથવા એપમાં આ આમંત્રણ કોડ દાખલ કરો: ${d('code')}`,
        `આ આમંત્રણ ${d('expiresOn')} ના રોજ સમાપ્ત થશે. તમારી ઓળખની ખાતરી માટે એપ આ જ ઈમેલ સરનામે એક વન-ટાઇમ કોડ મોકલશે. જો તમે આની અપેક્ષા ન રાખી હોય, તો આ ઈમેલને અવગણો.`,
      ],
      linkLabel: 'આમંત્રણ ખોલો',
    }),
  },
  customer_otp: {
    en: (d) => ({
      subject: 'Your Insuraa verification code',
      lines: [`Your Insuraa Customer verification code is ${d('otp')}.`, 'It expires in 10 minutes. Never share this code with anyone, including your agent.'],
    }),
    hi: (d) => ({
      subject: 'आपका Insuraa सत्यापन कोड',
      lines: [`आपका Insuraa Customer सत्यापन कोड ${d('otp')} है।`, 'यह 10 मिनट में समाप्त हो जाएगा। यह कोड किसी के साथ साझा न करें, अपने एजेंट के साथ भी नहीं।'],
    }),
    gu: (d) => ({
      subject: 'તમારો Insuraa ચકાસણી કોડ',
      lines: [`તમારો Insuraa Customer ચકાસણી કોડ ${d('otp')} છે.`, 'તે 10 મિનિટમાં સમાપ્ત થશે. આ કોડ કોઈની સાથે શેર કરશો નહીં, તમારા એજન્ટ સાથે પણ નહીં.'],
    }),
  },
  customer_password_reset_otp: {
    en: (d) => ({
      subject: 'Reset your Insuraa Customer password',
      lines: ['Someone asked to reset the password of your Insuraa Customer account.', `Your code is ${d('otp')}. It expires in 10 minutes. If this wasn't you, ignore this email; your password stays the same.`],
    }),
    hi: (d) => ({
      subject: 'अपना Insuraa Customer पासवर्ड रीसेट करें',
      lines: ['किसी ने आपके Insuraa Customer खाते का पासवर्ड रीसेट करने का अनुरोध किया है।', `आपका कोड ${d('otp')} है। यह 10 मिनट में समाप्त हो जाएगा। अगर यह अनुरोध आपने नहीं किया, तो इस ईमेल को अनदेखा करें; आपका पासवर्ड नहीं बदलेगा।`],
    }),
    gu: (d) => ({
      subject: 'તમારો Insuraa Customer પાસવર્ડ રીસેટ કરો',
      lines: ['કોઈએ તમારા Insuraa Customer એકાઉન્ટનો પાસવર્ડ રીસેટ કરવાની વિનંતી કરી છે.', `તમારો કોડ ${d('otp')} છે. તે 10 મિનિટમાં સમાપ્ત થશે. જો આ વિનંતી તમે ન કરી હોય, તો આ ઈમેલને અવગણો; તમારો પાસવર્ડ બદલાશે નહીં.`],
    }),
  },
};

export const customerCopy = (template: CustomerEmailTemplate, data: Record<string, string | number>): Copy => {
  const d = (k: string) => String(data[k] ?? '');
  const lang: Lang = data.language === 'gu' || data.language === 'hi' ? data.language : 'en';
  return COPY[template][lang](d);
};
