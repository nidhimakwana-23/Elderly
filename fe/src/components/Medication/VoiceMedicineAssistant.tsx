import React, { useState, useRef, useEffect } from 'react';
import { format } from 'date-fns';
import {
  Mic,
  MicOff,
  CheckCircle2,
  AlertTriangle,
  HelpCircle,
  Clock,
  Loader2,
  Send,
  Volume2,
  RotateCcw,
  Keyboard,
} from 'lucide-react';
import { toast } from 'sonner';
import { useProcessVoiceAdherence } from '../../hooks/medicine-logs/useProcessVoiceAdherence';
import type {
  VoiceAdherenceResponse,
  VoiceCandidateMedicine,
} from '../../types/medication';

// Lightweight Web Speech API types for TypeScript compatibility
interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence: number;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  [index: number]: SpeechRecognitionAlternativeLike;
}

interface SpeechRecognitionEventLike extends Event {
  results: {
    length: number;
    [index: number]: SpeechRecognitionResultLike;
  };
}

interface SpeechRecognitionErrorEventLike extends Event {
  error: string;
  message?: string;
}

interface SpeechRecognitionLike extends EventTarget {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  onstart: ((ev: Event) => void) | null;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: ((ev: Event) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionConstructor = new () => SpeechRecognitionLike;

function getSpeechRecognitionConstructor(): SpeechRecognitionConstructor | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

interface LanguageOption {
  code: 'en-US' | 'hi-IN' | 'gu-IN';
  label: string;
  example: string;
}

const LANGUAGE_OPTIONS: LanguageOption[] = [
  {
    code: 'en-US',
    label: 'English',
    example: 'I have taken my medicine today.',
  },
  {
    code: 'hi-IN',
    label: 'हिन्दी (Hindi)',
    example: 'आज मैंने दवाई ले ली है।',
  },
  {
    code: 'gu-IN',
    label: 'ગુજરાતી (Gujarati)',
    example: 'મેં આજે દવા લઈ લીધી છે.',
  },
];

interface VoiceMedicineAssistantProps {
  elderlyId: string | undefined;
  activeMemberName: string;
  isSelf: boolean;
  onVoiceUpdated?: () => void;
}

export const VoiceMedicineAssistant: React.FC<VoiceMedicineAssistantProps> = ({
  elderlyId,
  activeMemberName,
  isSelf,
  onVoiceUpdated,
}) => {
  const [selectedLang, setSelectedLang] = useState<'en-US' | 'hi-IN' | 'gu-IN'>('en-US');
  const [isListening, setIsListening] = useState(false);
  const [audioDetected, setAudioDetected] = useState(false);
  const [micStatusNote, setMicStatusNote] = useState<string | null>(null);
  const [micWarning, setMicWarning] = useState<string | null>(null);
  const [audioInputs, setAudioInputs] = useState<{ deviceId: string; label: string }[]>([]);
  const [interimText, setInterimText] = useState('');
  const [recognizedText, setRecognizedText] = useState('');
  const [speechError, setSpeechError] = useState<string | null>(null);
  const [showManualInput, setShowManualInput] = useState(false);
  const [manualText, setManualText] = useState('');
  const [lastResult, setLastResult] = useState<VoiceAdherenceResponse | null>(null);

  // Track disambiguation state when multiple medicines are scheduled
  const [clarificationState, setClarificationState] = useState<{
    pendingIntent: 'MEDICINE_TAKEN' | 'MEDICINE_NOT_TAKEN' | 'MEDICINE_PENDING';
    candidateLogIds: string[];
  } | null>(null);

  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const voiceMutation = useProcessVoiceAdherence(elderlyId);

  const speechSupported = getSpeechRecognitionConstructor() !== null;
  const activeLanguageOption =
    LANGUAGE_OPTIONS.find((l) => l.code === selectedLang) ?? LANGUAGE_OPTIONS[0]!;

  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.abort();
        } catch {
          // Ignore cleanup abort errors
        }
      }
    };
  }, []);

  // Reset local voice card state when active member changes
  useEffect(() => {
    setLastResult(null);
    setRecognizedText('');
    setInterimText('');
    setClarificationState(null);
    setSpeechError(null);
  }, [elderlyId]);

  const submitStatement = async (
    text: string,
    speechConfidence?: number,
    selectedLogId?: string,
  ) => {
    if (!elderlyId) return;
    const trimmed = text.trim();
    if (!trimmed && !selectedLogId) return;

    setSpeechError(null);
    const todayString = format(new Date(), 'yyyy-MM-dd');

    try {
      const response = await voiceMutation.mutateAsync({
        patientId: elderlyId,
        recognizedText: trimmed,
        language: selectedLang,
        scheduledDate: todayString,
        ...(speechConfidence !== undefined ? { speechConfidence } : {}),
        ...(selectedLogId ? { selectedLogId } : {}),
        ...(clarificationState
          ? {
              pendingIntent: clarificationState.pendingIntent,
              candidateLogIds: clarificationState.candidateLogIds,
            }
          : {}),
      });

      setLastResult(response);

      if (
        response.outcome === 'NEEDS_CLARIFICATION' &&
        response.candidates &&
        response.candidates.length > 0 &&
        (response.intent === 'MEDICINE_TAKEN' ||
          response.intent === 'MEDICINE_NOT_TAKEN' ||
          response.intent === 'MEDICINE_PENDING')
      ) {
        setClarificationState({
          pendingIntent: response.intent,
          candidateLogIds: response.candidates.map((c) => c.logId),
        });
      } else {
        setClarificationState(null);
      }

      if (response.updated) {
        onVoiceUpdated?.();
        if (response.intent === 'MEDICINE_TAKEN') {
          toast.success(response.message);
        } else if (response.intent === 'MEDICINE_NOT_TAKEN') {
          toast.warning(response.message);
        } else {
          toast.info(response.message);
        }
      } else if (response.duplicatePrevented) {
        toast.info(response.message);
      } else if (response.outcome === 'NEEDS_CLARIFICATION') {
        toast.info(response.message);
      } else if (
        response.outcome === 'UNCLEAR_SPEECH' ||
        response.outcome === 'NO_MEDICINES_SCHEDULED' ||
        response.outcome === 'MEDICINE_NOT_FOUND'
      ) {
        toast.warning(response.message);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to process voice update.';
      setSpeechError(msg);
      toast.error(msg);
    }
  };

  const handleToggleListening = async () => {
    if (isListening && recognitionRef.current) {
      recognitionRef.current.stop();
      setIsListening(false);
      setAudioDetected(false);
      return;
    }

    if (typeof window !== 'undefined' && !window.isSecureContext) {
      setSpeechError(
        'Microphone speech detection requires a secure context (http://localhost or HTTPS). Please open the app via http://localhost:5173 or type your statement below.',
      );
      setShowManualInput(true);
      return;
    }

    const SpeechRecognitionCtor = getSpeechRecognitionConstructor();
    if (!SpeechRecognitionCtor) {
      setSpeechError(
        'Voice recognition is not supported in this browser. Please open in Google Chrome or Microsoft Edge, or type what you want to confirm below.',
      );
      setShowManualInput(true);
      return;
    }

    // Ensure any previous recognition session is cleanly aborted before starting a new one
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {
        // Ignore abort errors
      }
      recognitionRef.current = null;
    }

    setSpeechError(null);
    setInterimText('');
    setAudioDetected(false);
    setMicStatusNote(null);
    setMicWarning(null);

    // Pre-flight microphone permission & hardware check via getUserMedia
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        const probeStream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: false,
        });
        const audioTrack = probeStream.getAudioTracks()[0];
        if (!audioTrack) {
          probeStream.getTracks().forEach((t) => t.stop());
          setSpeechError(
            'No microphone was found on your device. Please connect a microphone or type your statement below.',
          );
          setShowManualInput(true);
          return;
        }
        const trackLabel = audioTrack.label || 'Default Microphone';
        setMicStatusNote(
          audioTrack.muted
            ? `Microphone detected (${trackLabel}), but it appears muted in system settings.`
            : `Mic connected: ${trackLabel}`,
        );

        // Enumerate all audio input devices so user can spot speaker/loopback defaults
        if (navigator.mediaDevices.enumerateDevices) {
          try {
            const devices = await navigator.mediaDevices.enumerateDevices();
            const mics = devices
              .filter((d) => d.kind === 'audioinput')
              .map((d, idx) => ({
                deviceId: d.deviceId,
                label: d.label || `Audio Input ${idx + 1}`,
              }));
            setAudioInputs(mics);
          } catch {
            // Ignore enumerateDevices failure
          }
        }

        const isLoopbackOrSpeaker =
          /stereo\s*mix|what\s*u\s*hear|loopback|speaker|wave\s*out|cable\s*output|vb-audio/i.test(
            trackLabel,
          );
        if (isLoopbackOrSpeaker) {
          setMicWarning(
            `Your browser is using "${trackLabel}" (speaker/loopback) instead of a real microphone. Click the camera/mic icon in Chrome's address bar (or open Windows Settings → System → Sound → Input) and switch the default input to your Microphone.`,
          );
          setShowManualInput(true);
        }

        // Release immediately so SpeechRecognition has exclusive mic access
        probeStream.getTracks().forEach((t) => t.stop());
      } catch (micErr) {
        const errName = (micErr as { name?: string })?.name ?? '';
        if (errName === 'NotAllowedError' || errName === 'PermissionDeniedError') {
          setSpeechError(
            'Microphone permission was denied. Please allow microphone access in your browser address bar, or type your statement below.',
          );
        } else if (errName === 'NotFoundError' || errName === 'DevicesNotFoundError') {
          setSpeechError(
            'No microphone device was detected. Please plug in a mic or type your statement below.',
          );
        } else {
          setSpeechError(
            `Could not access microphone (${errName || 'unknown error'}). You can type your statement below.`,
          );
        }
        setShowManualInput(true);
        return;
      }
    }

    const recognition = new SpeechRecognitionCtor();
    recognition.lang = selectedLang;
    recognition.interimResults = true;
    recognition.continuous = false;
    recognition.maxAlternatives = 1;

    let finalTranscript = '';
    let latestTranscript = '';
    let finalConfidence: number | undefined;
    let hasSubmitted = false;
    let receivedError = false;
    let heardSound = false;

    recognition.onstart = () => {
      setIsListening(true);
    };

    const extRec = recognition as unknown as {
      onaudiostart?: (() => void) | null;
      onsoundstart?: (() => void) | null;
      onspeechstart?: (() => void) | null;
      onnomatch?: (() => void) | null;
    };

    extRec.onaudiostart = () => {
      setIsListening(true);
    };

    extRec.onsoundstart = () => {
      heardSound = true;
      setAudioDetected(true);
    };

    extRec.onspeechstart = () => {
      heardSound = true;
      setAudioDetected(true);
    };

    extRec.onnomatch = () => {
      receivedError = true;
      setSpeechError(
        'Audio was heard, but speech could not be recognized into words. Please speak clearly or use the text input below.',
      );
      setShowManualInput(true);
    };

    recognition.onresult = (event) => {
      heardSound = true;
      setAudioDetected(true);
      let finals = '';
      let interim = '';
      for (let i = 0; i < event.results.length; i++) {
        const result = event.results[i];
        if (!result || !result[0]) continue;
        const alt = result[0];
        if (result.isFinal) {
          finals += `${alt.transcript} `;
          if (typeof alt.confidence === 'number') {
            finalConfidence = alt.confidence;
          }
        } else {
          interim += `${alt.transcript} `;
        }
      }
      finalTranscript = finals.trim();
      const combined = `${finals}${interim}`.trim();
      latestTranscript = combined;
      setInterimText(interim.trim());
      if (finalTranscript) {
        setRecognizedText(finalTranscript);
        setManualText(finalTranscript);
      } else if (combined) {
        setRecognizedText(combined);
        setManualText(combined);
      }
    };

    recognition.onerror = (event) => {
      receivedError = true;
      setIsListening(false);
      setAudioDetected(false);
      if (event.error === 'no-speech') {
        setSpeechError(
          'No speech was detected from your microphone. Make sure your mic is unmuted and speak right after clicking the button, or type below.',
        );
        setShowManualInput(true);
      } else if (event.error === 'audio-capture') {
        setSpeechError(
          'No working microphone was detected (audio-capture error). Check Windows microphone settings or type your statement below.',
        );
        setShowManualInput(true);
      } else if (event.error === 'network') {
        setSpeechError(
          'Browser speech-to-text service could not be reached (network error). If you are using an embedded browser or offline network, open in Chrome or type your statement below.',
        );
        setShowManualInput(true);
      } else if (event.error === 'language-not-supported') {
        setSpeechError(
          `Speech recognition for ${selectedLang} is not supported in this browser. Try English or type your statement below.`,
        );
        setShowManualInput(true);
      } else if (event.error === 'not-allowed' || event.error === 'service-not-allowed') {
        setSpeechError(
          'Microphone or speech service permission was blocked by the browser. Use Google Chrome at http://localhost:5173 or type your statement below.',
        );
        setShowManualInput(true);
      } else if (event.error !== 'aborted') {
        setSpeechError(`Speech recognition error (${event.error}). Please try again or type below.`);
        setShowManualInput(true);
      }
    };

    recognition.onend = () => {
      setIsListening(false);
      setAudioDetected(false);
      setInterimText('');
      const cleaned = (finalTranscript || latestTranscript).trim();
      if (cleaned && !hasSubmitted) {
        hasSubmitted = true;
        setRecognizedText(cleaned);
        setManualText(cleaned);
        void submitStatement(cleaned, finalConfidence);
      } else if (!cleaned && !receivedError) {
        setSpeechError(
          heardSound
            ? 'Your microphone detected sound, but your browser did not return transcribed text (the browser speech-to-text service may be unavailable here). Please open in Google Chrome or type your statement below.'
            : 'No speech text was captured. Check that your microphone is unmuted in Windows, or type your statement below.',
        );
        setShowManualInput(true);
      }
    };

    recognitionRef.current = recognition;
    try {
      recognition.start();
    } catch {
      setIsListening(false);
      setAudioDetected(false);
      setSpeechError('Could not start speech recognition. Please try again or type your statement below.');
      setShowManualInput(true);
    }
  };

  const handleCandidateSelect = (candidate: VoiceCandidateMedicine) => {
    void submitStatement(candidate.medicineName, 1, candidate.logId);
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualText.trim()) return;
    setRecognizedText(manualText.trim());
    void submitStatement(manualText.trim());
  };

  const handleReset = () => {
    setRecognizedText('');
    setInterimText('');
    setManualText('');
    setLastResult(null);
    setClarificationState(null);
    setSpeechError(null);
  };

  const speakFeedback = (message: string) => {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(message);
    utterance.lang = selectedLang;
    utterance.rate = 0.92;
    window.speechSynthesis.speak(utterance);
  };

  const displayedSpeech = interimText || recognizedText;

  return (
    <section
      aria-label="Voice-Based Medicine Adherence Assistant"
      className="bg-white rounded-2xl shadow-sm border-2 border-indigo-100 p-5 sm:p-6 mb-6"
    >
      {/* Header & Instructions */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-4">
        <div>
          <h2 className="text-xl sm:text-2xl font-extrabold text-indigo-950 flex items-center gap-2">
            <span className="inline-flex items-center justify-center w-9 h-9 rounded-full bg-indigo-100 text-indigo-700">
              <Mic size={20} />
            </span>
            Voice Medicine Check-In
          </h2>
          <p className="text-base text-slate-600 mt-1">
            {isSelf
              ? 'Press the microphone button and speak naturally about today’s medicine.'
              : `Speaking for ${activeMemberName}’s medicine schedule today.`}
          </p>
        </div>

        <button
          type="button"
          onClick={() => setShowManualInput((prev) => !prev)}
          className="inline-flex items-center gap-1.5 text-sm font-medium text-indigo-700 hover:text-indigo-900 bg-indigo-50 hover:bg-indigo-100 px-3 py-2 rounded-lg transition-colors self-start sm:self-auto"
        >
          <Keyboard size={16} />
          <span>{showManualInput ? 'Hide Text Input' : 'Type / Edit Text'}</span>
        </button>
      </div>

      {/* Language Selector */}
      <div className="mb-5">
        <p className="text-sm font-semibold text-slate-700 mb-2">
          Select Language (English / हिन्दी / ગુજરાતી):
        </p>
        <div className="flex flex-wrap gap-2">
          {LANGUAGE_OPTIONS.map((lang) => {
            const active = selectedLang === lang.code;
            return (
              <button
                key={lang.code}
                type="button"
                disabled={isListening || voiceMutation.isPending}
                onClick={() => setSelectedLang(lang.code)}
                className={`px-4 py-2.5 rounded-xl text-base font-semibold border-2 transition-all ${
                  active
                    ? 'bg-indigo-600 text-white border-indigo-600 shadow-sm'
                    : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                } disabled:opacity-60`}
              >
                {lang.label}
              </button>
            );
          })}
        </div>
        <p className="text-sm text-slate-500 mt-2">
          Example: <span className="font-medium text-slate-700">&ldquo;{activeLanguageOption.example}&rdquo;</span>
        </p>
      </div>

      {/* Large Elderly-Friendly Microphone Button */}
      <div className="flex flex-col items-center justify-center py-4 bg-gradient-to-b from-indigo-50/70 to-white rounded-2xl border border-indigo-100 px-4">
        <button
          type="button"
          onClick={handleToggleListening}
          disabled={!elderlyId || voiceMutation.isPending}
          className={`w-full sm:w-auto min-w-[280px] px-8 py-5 rounded-2xl font-bold text-lg sm:text-xl flex items-center justify-center gap-3 shadow-lg transition-all active:scale-[0.98] disabled:opacity-50 ${
            isListening
              ? 'bg-red-600 hover:bg-red-700 text-white ring-4 ring-red-200 animate-pulse'
              : 'bg-indigo-600 hover:bg-indigo-700 text-white ring-4 ring-indigo-100'
          }`}
        >
          {voiceMutation.isPending ? (
            <>
              <Loader2 size={28} className="animate-spin" />
              <span>Checking What You Said...</span>
            </>
          ) : isListening ? (
            <>
              <MicOff size={28} />
              <span>
                {audioDetected ? 'Hearing Speech... Tap to Stop' : 'Listening... Tap to Stop'}
              </span>
            </>
          ) : (
            <>
              <Mic size={28} />
              <span>Speak About Your Medicine</span>
            </>
          )}
        </button>

        {micStatusNote && (
          <p className="text-xs font-medium text-indigo-700 mt-2.5 text-center">
            {micStatusNote}
          </p>
        )}

        {micWarning && (
          <div className="mt-3 p-3.5 rounded-xl bg-amber-50 border border-amber-300 text-amber-950 text-xs sm:text-sm max-w-xl w-full">
            <p className="font-bold flex items-center gap-1.5">
              <AlertTriangle size={16} className="text-amber-600 shrink-0" />
              Wrong Audio Input Selected
            </p>
            <p className="mt-1">{micWarning}</p>
            {audioInputs.length > 0 && (
              <div className="mt-2">
                <span className="font-semibold">Detected audio inputs on this PC:</span>
                <ul className="list-disc list-inside mt-0.5 text-xs text-amber-900">
                  {audioInputs.map((d) => (
                    <li key={d.deviceId || d.label}>{d.label}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {!speechSupported && (
          <p className="text-sm text-amber-700 mt-3 text-center">
            Browser speech recognition is unavailable here. Use the text box below to test or enter your statement.
          </p>
        )}
      </div>

      {/* Optional / Fallback Editable Text Input */}
      {showManualInput && (
        <form onSubmit={handleManualSubmit} className="mt-4 flex flex-col sm:flex-row gap-2">
          <input
            type="text"
            value={manualText}
            onChange={(e) => setManualText(e.target.value)}
            placeholder={`Type what you said (e.g. "${activeLanguageOption.example}")`}
            className="flex-1 px-4 py-3 text-base rounded-xl border-2 border-slate-300 focus:border-indigo-500 focus:outline-none bg-white"
            disabled={voiceMutation.isPending}
          />
          <button
            type="submit"
            disabled={!manualText.trim() || voiceMutation.isPending || !elderlyId}
            className="px-6 py-3 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-xl flex items-center justify-center gap-2 text-base disabled:opacity-50"
          >
            <Send size={18} />
            <span>Confirm Statement</span>
          </button>
        </form>
      )}

      {/* Recognized Speech Verification Display */}
      {displayedSpeech && (
        <div className="mt-5 p-4 rounded-xl bg-slate-50 border-2 border-slate-200">
          <div className="flex items-center justify-between gap-2 mb-1">
            <span className="text-xs font-bold uppercase tracking-wider text-slate-500">
              {isListening ? 'Listening — Recognized So Far:' : 'Recognized Speech (Verify):'}
            </span>
            {recognizedText && !isListening && (
              <button
                type="button"
                onClick={handleReset}
                className="text-xs font-medium text-slate-500 hover:text-slate-700 inline-flex items-center gap-1"
              >
                <RotateCcw size={13} />
                Clear
              </button>
            )}
          </div>
          <p className="text-lg sm:text-xl font-semibold text-slate-900 leading-relaxed">
            &ldquo;{displayedSpeech}&rdquo;
          </p>
        </div>
      )}

      {/* Speech / Network Error */}
      {speechError && (
        <div className="mt-4 p-4 rounded-xl bg-red-50 border-2 border-red-200 text-red-900 flex items-start gap-3">
          <AlertTriangle size={22} className="text-red-600 shrink-0 mt-0.5" />
          <p className="text-base font-medium">{speechError}</p>
        </div>
      )}

      {/* NLP Result & Confirmation Status */}
      {lastResult && (
        <div
          role="status"
          aria-live="polite"
          className={`mt-4 p-5 rounded-xl border-2 ${
            lastResult.outcome === 'UPDATED' && lastResult.intent === 'MEDICINE_TAKEN'
              ? 'bg-emerald-50 border-emerald-300 text-emerald-950'
              : lastResult.outcome === 'UPDATED' && lastResult.intent === 'MEDICINE_NOT_TAKEN'
              ? 'bg-rose-50 border-rose-300 text-rose-950'
              : lastResult.outcome === 'UPDATED' && lastResult.intent === 'MEDICINE_PENDING'
              ? 'bg-amber-50 border-amber-300 text-amber-950'
              : lastResult.outcome === 'NEEDS_CLARIFICATION'
              ? 'bg-indigo-50 border-indigo-300 text-indigo-950'
              : lastResult.outcome === 'ALREADY_CONFIRMED'
              ? 'bg-sky-50 border-sky-300 text-sky-950'
              : 'bg-amber-50 border-amber-300 text-amber-950'
          }`}
        >
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
              {lastResult.outcome === 'UPDATED' && lastResult.intent === 'MEDICINE_TAKEN' ? (
                <CheckCircle2 size={28} className="text-emerald-600 shrink-0 mt-0.5" />
              ) : lastResult.outcome === 'UPDATED' && lastResult.intent === 'MEDICINE_PENDING' ? (
                <Clock size={28} className="text-amber-600 shrink-0 mt-0.5" />
              ) : lastResult.outcome === 'NEEDS_CLARIFICATION' ? (
                <HelpCircle size={28} className="text-indigo-600 shrink-0 mt-0.5" />
              ) : (
                <AlertTriangle size={28} className="text-amber-600 shrink-0 mt-0.5" />
              )}

              <div>
                <p className="text-lg font-bold leading-snug">{lastResult.message}</p>
                <div className="flex flex-wrap items-center gap-2 mt-2 text-xs font-semibold">
                  <span className="px-2.5 py-0.5 rounded-full bg-white/80 border border-current/20">
                    Intent: {lastResult.intent}
                  </span>
                  {lastResult.log?.takenTime && (
                    <span className="px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200">
                      Confirmed at {lastResult.log.takenTime}
                    </span>
                  )}
                  {lastResult.duplicatePrevented && (
                    <span className="px-2.5 py-0.5 rounded-full bg-sky-100 text-sky-800 border border-sky-200">
                      Duplicate Prevented
                    </span>
                  )}
                </div>
              </div>
            </div>

            <button
              type="button"
              onClick={() => speakFeedback(lastResult.message)}
              title="Read message aloud"
              className="p-2 rounded-lg bg-white/70 hover:bg-white text-slate-700 border border-slate-200 shrink-0"
            >
              <Volume2 size={20} />
            </button>
          </div>

          {/* Multi-medicine or uncertainty clarification options */}
          {lastResult.outcome === 'NEEDS_CLARIFICATION' &&
            lastResult.candidates &&
            lastResult.candidates.length > 0 && (
              <div className="mt-4 pt-3 border-t border-indigo-200/70">
                <p className="text-sm font-bold mb-2">
                  {lastResult.intent === 'MEDICINE_UNCERTAIN'
                    ? 'Your scheduled medicines for today:'
                    : 'Tap the medicine you meant (or click Speak and say its name):'}
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  {lastResult.candidates.map((cand) => (
                    <button
                      key={cand.logId}
                      type="button"
                      disabled={
                        voiceMutation.isPending ||
                        lastResult.intent === 'MEDICINE_UNCERTAIN'
                      }
                      onClick={() => handleCandidateSelect(cand)}
                      className="text-left p-3.5 rounded-xl bg-white hover:bg-indigo-100 border-2 border-indigo-200 transition-colors disabled:opacity-75"
                    >
                      <div className="font-bold text-base text-indigo-950">
                        {cand.medicineName}
                      </div>
                      <div className="text-sm text-slate-600 mt-0.5">
                        {cand.dosage} • {cand.scheduledTime}
                        {cand.period ? ` (${cand.period})` : ''} • Status: {cand.status}
                      </div>
                    </button>
                  ))}
                </div>
              </div>
            )}
        </div>
      )}
    </section>
  );
};
