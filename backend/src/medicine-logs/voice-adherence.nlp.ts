import { GoogleGenerativeAI } from '@google/generative-ai';
import { z } from 'zod';
import type { VoiceAdherenceIntent } from './medicine-logs.types';
import { logger } from '../utils/logger';

export interface NlpClassificationResult {
  intent: VoiceAdherenceIntent;
  confidence: number;
  languageDetected: 'en' | 'hi' | 'gu' | 'mixed' | 'unknown';
  periodCue?: 'Morning' | 'Afternoon' | 'Evening' | 'Night' | undefined;
  safetyReason?: string | undefined;
  usedLlmFallback?: boolean | undefined;
}

const LlmOutputSchema = z.object({
  intent: z.enum([
    'MEDICINE_TAKEN',
    'MEDICINE_NOT_TAKEN',
    'MEDICINE_PENDING',
    'MEDICINE_UNCERTAIN',
    'UNCLEAR',
  ]),
  confidence: z.number().min(0).max(1),
});

// ─── Multilingual Pattern Dictionaries ────────────────────────────────────────

const UNCERTAINTY_PATTERNS: RegExp[] = [
  // English
  /\bdon'?t\s+remember\b/i,
  /\bdo\s+not\s+remember\b/i,
  /\bcan'?t\s+remember\b/i,
  /\bcannot\s+remember\b/i,
  /\bdon'?t\s+recall\b/i,
  /\bnot\s+sure\b/i,
  /\bunsure\b/i,
  /\buncertain\b/i,
  /\bwhether\s+i\s+(took|have\s+taken)\b/i,
  /\bif\s+i\s+(took|have\s+taken)\b/i,
  /\bdid\s+i\s+take\b/i,
  /\bhave\s+i\s+taken\b/i,
  /\bforgot\s+if\b/i,
  /\bmaybe\s+i\s+took\b/i,
  /\bmight\s+have\s+taken\b/i,
  /\bconfused\b/i,
  // Gujarati (Unicode + Romanized)
  /યાદ\s*નથી/,
  /યાદ\s*ના/,
  /ખબર\s*નથી/,
  /નક્કી\s*નથી/,
  /પક્કું\s*નથી/,
  /લીધી\s*(છે\s*)?કે\s*નહ[ીિ]/,
  /લીધું\s*(છે\s*)?કે\s*નહ[ીિ]/,
  /ખાધી\s*(છે\s*)?કે\s*નહ[ીિ]/,
  /પીધી\s*(છે\s*)?કે\s*નહ[ીિ]/,
  /\byaad\s+nathi\b/i,
  /\bkhabar\s+nathi\b/i,
  /\blidhi\s+ke\s+nahi\b/i,
  // Hindi (Unicode + Romanized)
  /याद\s*नह[ीं]/,
  /पता\s*नह[ीं]/,
  /मालूम\s*नह[ीं]/,
  /पक्का\s*नह[ीं]/,
  /ल[ीि]\s*(है\s*)?(या|कि)\s*नह[ीं]/,
  /खाई\s*(है\s*)?(या|कि)\s*नह[ीं]/,
  /प[ीि]\s*(है\s*)?(या|कि)\s*नह[ीं]/,
  /लिया\s*(है\s*)?(या|कि)\s*नह[ीं]/,
  /\byaad\s+nahi\b/i,
  /\bpata\s+nahi\b/i,
  /\bli\s+ya\s+nahi\b/i,
];

const PENDING_PATTERNS: RegExp[] = [
  // English
  /\bwill\s+take\b/i,
  /\bi'?ll\s+take\b/i,
  /\bgoing\s+to\s+take\b/i,
  /\babout\s+to\s+take\b/i,
  /\btake\s+(it|them|my\s+medicine|medicine|tablet|pill|dose)?\s*(later|soon|shortly|tonight|in\s+a\s+bit|in\s+some\s+time|afterwards)\b/i,
  /\btake\s+(it|them|my\s+medicine|medicine|tablet|pill)?\s*after\s+(lunch|dinner|breakfast|food|meal|meals|eating|a\s+while)\b/i,
  /\bnot\s+yet.{0,25}(will|later|soon|going\s+to)\b/i,
  /\bkeep\s+(it\s+)?pending\b/i,
  /\bmark\s+(as\s+)?pending\b/i,
  // Gujarati
  /પછી\s*(લઈશ|લઇશ|ખાઈશ|પીશ|લેવાની|લેવાનું)/,
  /થોડી\s*વાર\s*(પછી|માં)/,
  /હમણાં\s*(લઈશ|લઇશ|ખાઈશ|પીશ)/,
  /જમીને\s*(લઈશ|લઇશ|ખાઈશ)/,
  /સાંજે\s*(લઈશ|લઇશ)/,
  /રાત્રે\s*(લઈશ|લઇશ)/,
  /(દવા|ગોળી|ટેબ્લેટ).{0,20}(લઈશ|લઇશ|ખાઈશ|પીશ)/,
  /\bpach?hi\s+(laish|lais)\b/i,
  // Hindi
  /बाद\s*में\s*(लूँगा|लूंगा|लूंगी|लूँगी|खाऊँगा|खाऊंगा|खाऊंगी|पीऊंगा|पीऊंगी|ले\s*लूँगा|ले\s*लूंगा|ले\s*लूंगी)/,
  /थोड़ी\s*देर\s*में/,
  /कुछ\s*देर\s*में/,
  /अभी\s*(लूँगा|लूंगा|लूंगी|खाऊंगा|खाऊंगी|ले\s*लूँगा|ले\s*लूंगा|ले\s*लूंगी)/,
  /खाना\s*खाके\s*(लूँगा|लूंगा|लूंगी)/,
  /(दवा|दवाई|गोली).{0,20}(लूँगा|लूंगा|लूंगी|खाऊंगा|खाऊंगी|पीऊंगा)/,
  /\bbaad\s+mein?\s+(lunga|lungi|khaunga|khaungi)\b/i,
];

// Negation & missed/forgot indicators across EN/HI/GU — used both for NOT_TAKEN
// and as a hard safety shield preventing MEDICINE_TAKEN classification.
const NEGATION_TOKENS: RegExp[] = [
  // English
  /\bnot\b/i,
  /\bno\b/i,
  /\bnever\b/i,
  /\bhaven'?t\b/i,
  /\bhasn'?t\b/i,
  /\bdidn'?t\b/i,
  /\bdon'?t\b/i,
  /\bdoesn'?t\b/i,
  /\bwon'?t\b/i,
  /\bcan'?t\b/i,
  /\bcannot\b/i,
  /\bcouldn'?t\b/i,
  /\bwithout\b/i,
  /\bforgot\b/i,
  /\bforgotten\b/i,
  /\bforget\b/i,
  /\bmissed\b/i,
  /\bmiss\b/i,
  /\bskipped\b/i,
  /\bskip\b/i,
  /\bunable\s+to\s+take\b/i,
  /\byet\s+to\s+take\b/i,
  // Gujarati
  /નથી/,
  /નહ[ીિ]ં?/,
  /નહિ/,
  /\bna\b/i,
  /ના\s+(લીધી|ખાધી|પીધી|લઈ|લઇ)/,
  /ભૂલી\s*(ગયો|ગઈ|ગયા)/,
  /ભૂલ[ીિ]/,
  /રહી\s*(ગઈ|ગયો|ગયું)/,
  /ચૂકી\s*(ગયો|ગઈ)/,
  /બાકી\s*છે/,
  /\bnathi\b/i,
  /\bbhuli\s+(gayo|gai)\b/i,
  // Hindi
  /नह[ीं]/,
  /नही/,
  /मत/,
  /ना\s+(ली|खाई|पी|लिया)/,
  /भूल\s*(गया|गई|गयी|गए)/,
  /छूट\s*(गया|गई|गयी)/,
  /रह\s*(गया|गई|गयी)/,
  /बाकी\s*है/,
  /\bnahin?\b/i,
  /\bbhul\s+(gaya|gayi|gai)\b/i,
];

const TAKEN_VERB_PATTERNS: RegExp[] = [
  // English
  /\btook\b/i,
  /\btaken\b/i,
  /\bhave\s+taken\b/i,
  /\bhad\s+(my|the|a|all)?\s*(medicine|meds|medication|tablet|tablets|pill|pills|capsule|syrup|dose)\b/i,
  /\bswallowed\b/i,
  /\bconsumed\b/i,
  /\bfinished\b/i,
  /\bdrank\b/i,
  /\bate\b/i,
  /\bcompleted\b/i,
  // Gujarati
  /લઈ\s*લીધ[ીું]/,
  /લઇ\s*લીધ[ીું]/,
  /લીધ[ીું]\s*(છે|હતી)?/,
  /ખાઈ\s*લીધ[ીું]/,
  /ખાધ[ીું]\s*(છે)?/,
  /પી\s*લીધ[ીું]/,
  /પીધ[ીું]\s*(છે)?/,
  /\blai\s+lidhi\b/i,
  /\blidhi\s+che\b/i,
  // Hindi
  /ले\s*ल[ीि]\s*(है)?/,
  /ले\s*लिया\s*(है)?/,
  /ल[ीि]\s*है/,
  /लिया\s*है/,
  /खा\s*ल[ीि]\s*(है)?/,
  /खाई\s*(है)?/,
  /प[ीि]\s*ल[ीि]\s*(है)?/,
  /प[ीि]\s*है/,
  /\ble\s+li(\s+hai)?\b/i,
  /\bkha\s+li(\s+hai)?\b/i,
];

const MEDICINE_CONTEXT_PATTERNS: RegExp[] = [
  // English
  /\bmedicines?\b/i,
  /\bmedications?\b/i,
  /\bmeds?\b/i,
  /\btablets?\b/i,
  /\bpills?\b/i,
  /\bcapsules?\b/i,
  /\bsyrups?\b/i,
  /\bdrops?\b/i,
  /\bdoses?\b/i,
  /\binjections?\b/i,
  /\bvitamins?\b/i,
  // Gujarati
  /દવા(ઓ)?/,
  /ગોળ[ીિ](ઓ)?/,
  /ટેબ્લેટ/,
  /કેપ્સ્યુલ/,
  /સિરપ/,
  /\bdava\b/i,
  /\bgoli\b/i,
  // Hindi
  /दवा(ई|इयाँ|इयां|एं|एँ)?/,
  /गोल[ीि](याँ|यां)?/,
  /टैबलेट/,
  /कैप्सूल/,
  /सिरप/,
  /खुराक/,
  /\bdawai\b/i,
  /\bdawa\b/i,
];

const NOISE_ONLY_PATTERNS: RegExp[] = [
  /^[.\s,!?-]+$/,
  /^(um+|uh+|ah+|er+|hmm+|hello+|hi+|hey+|ok+|okay+|test(ing)?|aaa+|blah+)$/i,
];

export function normalizeSpeechText(text: string): string {
  return text
    .normalize('NFC')
    .replace(/[।,.;!?'"“”‘’()[\]{}]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function detectLanguage(text: string): NlpClassificationResult['languageDetected'] {
  const hasGu = /[\u0A80-\u0AFF]/.test(text);
  const hasHi = /[\u0900-\u097F]/.test(text);
  const hasEn = /[a-zA-Z]/.test(text);
  const count = [hasGu, hasHi, hasEn].filter(Boolean).length;
  if (count > 1) return 'mixed';
  if (hasGu) return 'gu';
  if (hasHi) return 'hi';
  if (hasEn) return 'en';
  return 'unknown';
}

export function detectPeriodCue(text: string): NlpClassificationResult['periodCue'] {
  if (/\bmorning\b|\bbreakfast\b|સવાર[ે]?|सुबह/i.test(text)) return 'Morning';
  if (/\bafternoon\b|\blunch\b|બપોર[ે]?|दोपहर/i.test(text)) return 'Afternoon';
  if (/\bevening\b|સાંજ[ે]?|शाम/i.test(text)) return 'Evening';
  if (/\bnight\b|\bbedtime\b|\bdinner\b|રાત[ે]?|રાત્રે|रात/i.test(text)) return 'Night';
  return undefined;
}

export function hasAnyNegation(text: string): boolean {
  return NEGATION_TOKENS.some((re) => re.test(text));
}

export function hasAnyUncertainty(text: string): boolean {
  return UNCERTAINTY_PATTERNS.some((re) => re.test(text));
}

const MEDICINE_NAME_STOP_WORDS = new Set([
  'daily',
  'once',
  'twice',
  'tablet',
  'tablets',
  'capsule',
  'capsules',
  'syrup',
  'drops',
  'cream',
  'injection',
  'hcl',
  'hydrochloride',
  'sodium',
  'calcium',
  'complex',
  'standard',
  'plus',
  'extra',
  'forte',
  'extended',
  'release',
]);

export function extractDistinctiveMedicineTokens(medicineName: string): string[] {
  return medicineName
    .toLowerCase()
    .replace(/[^a-z0-9\u0900-\u097F\u0A80-\u0AFF\s]/g, ' ')
    .split(/\s+/)
    .filter(
      (t) =>
        (t.length >= 3 || (t.length >= 2 && /\d/.test(t))) &&
        !/^\d+(mg|ml|iu|mcg|g)?$/i.test(t) &&
        !MEDICINE_NAME_STOP_WORDS.has(t),
    );
}

export function hasMedicineContext(text: string, scheduledMedicineNames: string[] = []): boolean {
  if (MEDICINE_CONTEXT_PATTERNS.some((re) => re.test(text))) {
    return true;
  }
  const lower = text.toLowerCase();
  return scheduledMedicineNames.some((name) => {
    const tokens = extractDistinctiveMedicineTokens(name);
    return tokens.some((token) => lower.includes(token));
  });
}

/**
 * Validates any NLP/LLM output against strict safety invariants before any DB write.
 */
export function validateNlpSafety(
  originalText: string,
  candidate: NlpClassificationResult,
): NlpClassificationResult {
  const normalized = normalizeSpeechText(originalText);

  // Rule 1: Uncertainty words always force MEDICINE_UNCERTAIN
  if (hasAnyUncertainty(normalized)) {
    return {
      ...candidate,
      intent: 'MEDICINE_UNCERTAIN',
      safetyReason: 'Safety override: detected uncertainty/memory doubt phrase.',
    };
  }

  // Rule 2: Negation / missed / forgot words NEVER allow MEDICINE_TAKEN
  if (candidate.intent === 'MEDICINE_TAKEN' && hasAnyNegation(normalized)) {
    return {
      ...candidate,
      intent: 'MEDICINE_NOT_TAKEN',
      safetyReason: 'Safety override: negation detected; never mark negative statement as TAKEN.',
    };
  }

  return candidate;
}

async function classifyWithGeminiFallback(
  text: string,
  scheduledMedicineNames: string[],
): Promise<NlpClassificationResult | null> {
  const apiKey = process.env['GEMINI_API_KEY'];
  if (!apiKey) return null;

  try {
    const genAI = new GoogleGenerativeAI(apiKey);
    const model = genAI.getGenerativeModel({ model: 'gemini-1.5-flash' });
    const prompt = [
      'You are an intent classifier for an elderly medicine adherence tracker.',
      'Classify the user utterance (English, Hindi, or Gujarati) into EXACTLY ONE intent:',
      '- MEDICINE_TAKEN: Patient confirms they ALREADY took medicine.',
      '- MEDICINE_NOT_TAKEN: Patient states they did NOT take, forgot, skipped, or missed medicine.',
      '- MEDICINE_PENDING: Patient states they WILL take medicine later / soon.',
      '- MEDICINE_UNCERTAIN: Patient does not remember or is unsure whether they took medicine.',
      '- UNCLEAR: Unclear speech, unrelated speech, or just mentioning a medicine name without stating status.',
      `Patient scheduled medicines: ${scheduledMedicineNames.join(', ') || 'none'}`,
      `Utterance: ${JSON.stringify(text)}`,
      'Respond strictly with JSON: {"intent":"...", "confidence": 0.0}',
    ].join('\n');

    const result = await model.generateContent(prompt);
    const rawText = result.response.text().trim();
    const jsonMatch = /\{[\s\S]*\}/.exec(rawText);
    if (!jsonMatch) return null;

    const parsedJson = JSON.parse(jsonMatch[0]);
    const validated = LlmOutputSchema.safeParse(parsedJson);
    if (!validated.success) {
      logger.warn('[VoiceNLP] Invalid LLM output schema rejected:', validated.error.issues);
      return null;
    }

    if (validated.data.confidence < 0.7) {
      return {
        intent: 'UNCLEAR',
        confidence: validated.data.confidence,
        languageDetected: detectLanguage(text),
        periodCue: detectPeriodCue(text),
        safetyReason: 'LLM confidence below 0.70 threshold.',
        usedLlmFallback: true,
      };
    }

    return validateNlpSafety(text, {
      intent: validated.data.intent,
      confidence: validated.data.confidence,
      languageDetected: detectLanguage(text),
      periodCue: detectPeriodCue(text),
      usedLlmFallback: true,
    });
  } catch (err) {
    logger.warn('[VoiceNLP] Gemini fallback failed, keeping deterministic result:', err);
    return null;
  }
}

/**
 * Multilingual NLP Intent Classifier with deterministic safety guarantees.
 * Priority: Unclear/Noise -> Uncertainty -> Pending -> Negation/Not Taken -> Taken.
 */
export async function classifyVoiceIntent(
  rawText: string,
  options?: {
    scheduledMedicineNames?: string[];
    speechConfidence?: number;
    allowClarificationBareMedicine?: boolean;
  },
): Promise<NlpClassificationResult> {
  const normalized = normalizeSpeechText(rawText);
  const languageDetected = detectLanguage(normalized);
  const periodCue = detectPeriodCue(normalized);
  const scheduledNames = options?.scheduledMedicineNames ?? [];

  // 1. Unclear / empty / low recognition confidence checks
  if (!normalized || normalized.length < 2) {
    return {
      intent: 'UNCLEAR',
      confidence: 0,
      languageDetected,
      safetyReason: 'Empty or too short speech.',
    };
  }

  if (
    options?.speechConfidence !== undefined &&
    options.speechConfidence > 0 &&
    options.speechConfidence < 0.30
  ) {
    return {
      intent: 'UNCLEAR',
      confidence: options.speechConfidence,
      languageDetected,
      safetyReason: 'Speech recognition confidence is too low.',
    };
  }

  if (NOISE_ONLY_PATTERNS.some((re) => re.test(normalized))) {
    return {
      intent: 'UNCLEAR',
      confidence: 0.15,
      languageDetected,
      safetyReason: 'Recognized speech appears to be filler or noise.',
    };
  }

  // 2. Uncertainty (highest semantic priority — e.g. "I don't remember if I took it")
  if (hasAnyUncertainty(normalized)) {
    return validateNlpSafety(normalized, {
      intent: 'MEDICINE_UNCERTAIN',
      confidence: 0.93,
      languageDetected,
      periodCue,
    });
  }

  // 3. Pending / Future intention (must precede Taken — e.g. "I will take my medicine later")
  if (PENDING_PATTERNS.some((re) => re.test(normalized))) {
    // Guard: "I will NOT take my medicine" without deferral words is NOT_TAKEN
    const hasDeferral =
      /\b(later|soon|shortly|after|tonight|pending|bit)\b|પછી|વાર|હમણાં|જમીને|સાંજે|રાત્રે|बाद|देर|अभी/i.test(
        normalized,
      );
    if (hasAnyNegation(normalized) && !hasDeferral) {
      return validateNlpSafety(normalized, {
        intent: 'MEDICINE_NOT_TAKEN',
        confidence: 0.91,
        languageDetected,
        periodCue,
      });
    }
    return validateNlpSafety(normalized, {
      intent: 'MEDICINE_PENDING',
      confidence: 0.92,
      languageDetected,
      periodCue,
    });
  }

  const medContext = hasMedicineContext(normalized, scheduledNames);

  // 4. Negation / Missed / Forgot -> MEDICINE_NOT_TAKEN (must precede Taken!)
  if (hasAnyNegation(normalized)) {
    // Ensure there is either medicine context or clear intake action ("haven't taken", "didn't take", "forgot", "નથી લીધી", "नहीं ली")
    const hasIntakeActionOrMed =
      medContext ||
      TAKEN_VERB_PATTERNS.some((re) => re.test(normalized)) ||
      /\b(take|forgot|missed|skipped)\b|ભૂલ[ીિ]|રહી\s*ગ|ચૂકી|भूल|छूट|रह\s*ग/i.test(normalized);

    if (hasIntakeActionOrMed) {
      return validateNlpSafety(normalized, {
        intent: 'MEDICINE_NOT_TAKEN',
        confidence: 0.95,
        languageDetected,
        periodCue,
      });
    }
  }

  // 5. Affirmative MEDICINE_TAKEN (only when zero negation/uncertainty/pending and has intake verb + medicine context)
  const hasTakenVerb = TAKEN_VERB_PATTERNS.some((re) => re.test(normalized));
  const hasPronounConfirmation = /\b(yes|yeah|yep|done)\b.*\b(it|them|this|that)\b|હા\s*(લઈ|લીધ)|हाँ\s*(ले|ली|खा)/i.test(
    normalized,
  );

  if (hasTakenVerb && (medContext || hasPronounConfirmation || options?.allowClarificationBareMedicine)) {
    return validateNlpSafety(normalized, {
      intent: 'MEDICINE_TAKEN',
      confidence: 0.94,
      languageDetected,
      periodCue,
    });
  }

  // 6. Safety Rule: Never mark medicine as TAKEN just because patient mentions the medicine name
  if (medContext && !hasTakenVerb) {
    return {
      intent: 'UNCLEAR',
      confidence: 0.4,
      languageDetected,
      periodCue,
      safetyReason:
        'Medicine mentioned without a clear taken, not-taken, or pending confirmation.',
    };
  }

  // 7. Optional validated LLM fallback if GEMINI_API_KEY is configured
  const llmResult = await classifyWithGeminiFallback(normalized, scheduledNames);
  if (llmResult) {
    return llmResult;
  }

  return {
    intent: 'UNCLEAR',
    confidence: 0.2,
    languageDetected,
    periodCue,
    safetyReason: 'Could not determine a clear medicine adherence intent.',
  };
}
