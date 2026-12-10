import { useEffect, useState } from 'react';
import { AudioLines, Loader, Mic, MicOff, Square, X } from 'lucide-react';
import { usePress } from './usePress';

/**
 * The composer's microphone: dictation. A click starts listening and a
 * second click ends it; held, it listens until it is let go (so does Space
 * in the empty box). What was said is put into the message as text
 * (./useChatVoice), to be read over and sent like anything typed.
 *
 * While it listens the button is red with a stop square and a ring that
 * follows the microphone's level, and the box shows VoiceStatus above the
 * line.
 */
export default function ComposerMic({ voice, disabled, t }) {
  const ring = voice.talking ? Math.round(3 + voice.level * 10) : 0;
  const title = voice.transcribing ? t('chat.voice.transcribing')
    : voice.talking ? t('chat.voice.stop') : t('chat.voice.dictate');
  const handlers = usePress(voice, disabled);
  return (
    <button
      type="button"
      {...handlers}
      disabled={disabled || voice.transcribing}
      title={title}
      aria-label={title}
      aria-pressed={voice.talking}
      data-testid="composer-mic"
      data-state={voice.transcribing ? 'transcribing' : voice.talking ? 'recording' : 'idle'}
      style={ring ? { boxShadow: `0 0 0 ${ring}px rgb(239 68 68 / 0.3)` } : undefined}
      className={`flex-shrink-0 w-8 h-8 flex items-center justify-center rounded-full transition-colors touch-none select-none
        disabled:opacity-40 disabled:cursor-not-allowed
        ${voice.talking ? 'bg-red-500 text-white hover:bg-red-600' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'}`}
    >
      {voice.transcribing ? <Loader className="w-3.5 h-3.5 animate-spin" />
        : voice.talking ? <Square className="w-3 h-3 fill-current" /> : <Mic className="w-4 h-4" />}
    </button>
  );
}

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;

/** How long the microphone has been listening, counted from when this is drawn. */
function Elapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 250);
    return () => clearInterval(timer);
  }, []);
  return <span className="font-mono tabular-nums" data-testid="composer-voice-time">{clock(seconds)}</span>;
}

// The level meter's bars, each a share of the loudest; they move with the
// microphone, or pulse where the level is not known (the browser's own ear).
const BARS = [0.45, 0.8, 1, 0.65, 0.35];

/**
 * What the microphone is doing, in the message box above its line: listening
 * (a red dot, the time, a level meter, how to finish, and a way to throw the
 * take away), or turning what was said into text. Nothing while it is idle.
 */
export function VoiceStatus({ voice, t }) {
  if (voice.transcribing) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 text-xs text-gray-600" role="status" data-testid="composer-voice-status">
        <Loader className="w-3.5 h-3.5 animate-spin text-indigo-500" />
        {t('chat.voice.transcribing')}
      </div>
    );
  }
  if (!voice.talking) return null;
  return (
    <div className="flex items-center gap-2 rounded-t-2xl bg-red-50 px-3 py-2 text-xs text-red-700" role="status" data-testid="composer-voice-status">
      <span className="h-2 w-2 shrink-0 rounded-full bg-red-500 animate-pulse" />
      <span className="shrink-0 font-semibold">{t('chat.voice.recording')}</span>
      <Elapsed />
      <span className={`flex h-4 shrink-0 items-center gap-0.5 ${voice.level ? '' : 'animate-pulse'}`} aria-hidden="true">
        {BARS.map((share, i) => (
          <span key={i} className="w-0.5 rounded-full bg-red-500 transition-[height] duration-100"
            style={{ height: `${Math.max(3, Math.round(16 * share * Math.min(1, (voice.level || 0.35) * 2.5)))}px` }} />
        ))}
      </span>
      <span className="min-w-0 flex-1 truncate text-red-600 max-sm:hidden">{t('chat.voice.recordingHint')}</span>
      <button type="button" onClick={voice.cancel} data-testid="composer-voice-cancel"
        className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 font-medium text-red-700 hover:bg-red-100">
        <X className="w-3 h-3" />
        {t('common.cancel')}
      </button>
    </div>
  );
}

/**
 * The assistant's microphone when it is pressed to speak (Push to talk in
 * its settings) and not left open: a click starts the take and a second one
 * ends it, or it is held and let go, as the dictation microphone is; what
 * was said goes to the assistant at once. It is the one thing to press in
 * that mode, so it is larger than the box's other buttons, and red with a
 * stop square while it listens.
 */
export function AssistantTalkButton({ voice, disabled, t }) {
  const title = voice.transcribing ? t('chat.voice.transcribing')
    : voice.talking ? t('chat.voice.assistantTalkStop') : t('chat.voice.assistantTalk');
  const handlers = usePress(voice, disabled);
  return (
    <button
      type="button"
      {...handlers}
      disabled={disabled || voice.transcribing}
      title={title}
      aria-label={title}
      aria-pressed={voice.talking}
      data-testid="composer-assistant-talk"
      data-state={voice.transcribing ? 'transcribing' : voice.talking ? 'recording' : 'idle'}
      className={`flex-shrink-0 !w-12 !h-12 flex items-center justify-center rounded-full shadow transition-colors touch-none select-none
        [-webkit-touch-callout:none] disabled:opacity-40 disabled:cursor-not-allowed
        ${voice.talking ? 'bg-red-500 text-white hover:bg-red-600 animate-pulse' : 'bg-indigo-600 text-white hover:bg-indigo-700'}`}
    >
      {voice.transcribing ? <Loader className="!w-5 !h-5 animate-spin" />
        : voice.talking ? <Square className="!w-4 !h-4 fill-current" /> : <Mic className="!w-5 !h-5" />}
    </button>
  );
}

/**
 * The composer's second voice button, in Send's place while the box is
 * empty: it opens the voice assistant (in the page; on a phone, over an empty
 * conversation, its own page: `openAssistant` in pages/Chat.jsx), where the microphone
 * beside it only takes dictation for this message.
 */
export function AssistantButton({ onClick, t }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={t('chat.voice.assistantHint')}
      aria-label={t('chat.voice.assistant')}
      data-testid="composer-assistant"
      className="flex-shrink-0 w-8 h-8 flex items-center justify-center rounded-full bg-indigo-600 text-white hover:bg-indigo-700 transition-colors"
    >
      <AudioLines className="w-4 h-4" />
    </button>
  );
}

/**
 * In the same place while the assistant is open in the page: back to the
 * chat.
 */
export function AssistantCloseButton({ onClick, t }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={t('assistant.backToChat')}
      aria-label={t('assistant.backToChat')}
      data-testid="composer-assistant-close"
      className="flex-shrink-0 w-8 h-8 flex items-center justify-center rounded-full bg-gray-100 text-gray-600 hover:bg-gray-200 transition-colors"
    >
      <X className="w-4 h-4" />
    </button>
  );
}

/**
 * The microphone while the assistant is open in the page: a switch. On, the
 * assistant hears what is said and answers it (a spoken conversation); off,
 * it only reads what is written. It is on
 * when the assistant opens. A plain button, like the chat's own microphone,
 * not the box's main one, with no ring around it: on is how it normally
 * stands, so it is off that shows, in red. What the assistant hears is shown
 * by its mark.
 */
export function AssistantMicSwitch({ on, opening = false, disabled, onClick, t }) {
  const title = on ? t('chat.voice.assistantMicOff') : t('chat.voice.assistantMicOn');
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      data-testid="composer-assistant-mic"
      className={`flex-shrink-0 w-8 h-8 flex items-center justify-center rounded-full transition-colors
        disabled:opacity-40 disabled:cursor-not-allowed
        ${on ? 'bg-gray-100 text-gray-600 hover:bg-gray-200' : 'bg-red-100 text-red-600 hover:bg-red-200'}`}
    >
      {opening ? <Loader className="w-3.5 h-3.5 animate-spin" />
        : on ? <Mic className="w-4 h-4" /> : <MicOff className="w-4 h-4" />}
    </button>
  );
}
