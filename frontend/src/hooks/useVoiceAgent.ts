import { useCallback, useEffect, useRef, useState } from 'react';
import captureWorkletUrl from '../audio/capture-processor.worklet.js?url';
import playbackWorkletUrl from '../audio/playback-processor.worklet.js?url';
import { AgentConnection, AgentEvent, base64ToInt16, connectToAgent, Role } from '../websocket-presigned';

const INPUT_SAMPLE_RATE = 16000; // must match INPUT_SAMPLE_RATE in the agent
const DEFAULT_OUTPUT_SAMPLE_RATE = 24000; // must match OUTPUT_SAMPLE_RATE in the agent
const FRAME_SAMPLES = 1024; // 64 ms of audio per WebSocket message

export interface ConversationTurn {
  id: string;
  role: Role;
  text: string;
  timestamp: Date;
  final: boolean;
  interrupted: boolean;
}

export type ConversationStatus = 'idle' | 'connecting' | 'active';

export interface VoiceAgent {
  status: ConversationStatus;
  turns: ConversationTurn[];
  /** The model is producing a response (between response start and stop). */
  isGenerating: boolean;
  /** A response started but its transcript has not arrived yet. */
  awaitingTranscript: boolean;
  /** Assistant audio is playing. */
  isSpeaking: boolean;
  /** Short description of tool activity, for example "Using get_weather". */
  activity: string | null;
  /** Shown after the agent ends the conversation (for example after "goodbye"). */
  notice: string | null;
  error: string | null;
  start: () => Promise<void>;
  stop: () => void;
  sendText: (text: string) => void;
  clearError: () => void;
  clearNotice: () => void;
}

interface AudioResources {
  stream: MediaStream;
  captureContext: AudioContext;
  playbackContext: AudioContext;
  playbackNode: AudioWorkletNode;
}

async function createPlayback(sampleRate: number, onPlaying: (playing: boolean) => void) {
  const context = new AudioContext({ sampleRate });
  await context.audioWorklet.addModule(playbackWorkletUrl);
  const node = new AudioWorkletNode(context, 'playback-processor');
  node.port.onmessage = (event) => {
    if (event.data?.type === 'playing') onPlaying(event.data.playing);
  };
  node.connect(context.destination);
  return { context, node };
}

export function useVoiceAgent(): VoiceAgent {
  const [status, setStatus] = useState<ConversationStatus>('idle');
  const [turns, setTurns] = useState<ConversationTurn[]>([]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [awaitingTranscript, setAwaitingTranscript] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [activity, setActivity] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const connectionRef = useRef<AgentConnection | null>(null);
  const audioRef = useRef<AudioResources | null>(null);

  const releaseAudio = useCallback(() => {
    const audio = audioRef.current;
    audioRef.current = null;
    if (!audio) return;
    audio.stream.getTracks().forEach((track) => track.stop());
    void audio.captureContext.close();
    void audio.playbackContext.close();
  }, []);

  const resetActivity = useCallback(() => {
    setIsGenerating(false);
    setAwaitingTranscript(false);
    setIsSpeaking(false);
    setActivity(null);
  }, []);

  const stop = useCallback(() => {
    const connection = connectionRef.current;
    connectionRef.current = null;
    connection?.close();
    releaseAudio();
    resetActivity();
    setStatus('idle');
  }, [releaseAudio, resetActivity]);

  const upsertTurn = useCallback((id: string, role: Role, update: (turn: ConversationTurn) => ConversationTurn) => {
    setTurns((previous) => {
      const index = previous.findIndex((turn) => turn.id === id);
      if (index === -1) {
        const turn: ConversationTurn = { id, role, text: '', timestamp: new Date(), final: false, interrupted: false };
        return [...previous, update(turn)];
      }
      const next = [...previous];
      next[index] = update(next[index]);
      return next;
    });
  }, []);

  const playAudio = useCallback(async (base64: string, sampleRate: number) => {
    const audio = audioRef.current;
    if (!audio) return;
    if (audio.playbackContext.sampleRate !== sampleRate) {
      // The agent changed its output rate: rebuild playback at the new rate.
      void audio.playbackContext.close();
      const playback = await createPlayback(sampleRate, setIsSpeaking);
      audio.playbackContext = playback.context;
      audio.playbackNode = playback.node;
    }
    const pcm = base64ToInt16(base64);
    audio.playbackNode.port.postMessage(pcm.buffer, [pcm.buffer]);
  }, []);

  const handleEvent = useCallback(
    (event: AgentEvent) => {
      switch (event.type) {
        case 'bidi_audio_delta':
          void playAudio(event.audio, event.sample_rate);
          break;
        case 'bidi_transcript_delta':
          if (event.role === 'assistant') {
            setActivity(null);
            setAwaitingTranscript(false);
          }
          upsertTurn(event.content_id, event.role, (turn) => ({ ...turn, text: turn.text + event.delta }));
          break;
        case 'bidi_transcript_block':
          upsertTurn(event.content_id, event.role, (turn) => ({ ...turn, text: event.transcript, final: true }));
          break;
        case 'bidi_barge_in':
          // The user started talking: stop assistant speech immediately.
          audioRef.current?.playbackNode.port.postMessage({ type: 'clear' });
          setAwaitingTranscript(false);
          setTurns((previous) => {
            const last = previous[previous.length - 1];
            if (!last || last.role !== 'assistant') return previous;
            return [...previous.slice(0, -1), { ...last, interrupted: true, final: true }];
          });
          break;
        case 'bidi_response_start':
          setIsGenerating(true);
          setAwaitingTranscript(true);
          break;
        case 'bidi_response_stop':
          setIsGenerating(false);
          setAwaitingTranscript(false);
          setActivity(null);
          break;
        case 'bidi_tool_use_blocks':
          setActivity(`Using ${event.tools.join(', ')}`);
          break;
        case 'bidi_connection_stop':
          setNotice('The assistant ended the conversation.');
          break;
        default:
          break;
      }
    },
    [playAudio, upsertTurn],
  );

  const start = useCallback(async () => {
    if (connectionRef.current) return;
    setError(null);
    setNotice(null);
    setTurns([]);
    setStatus('connecting');
    try {
      // 1. Microphone. Echo cancellation keeps the agent from hearing its own voice.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      // 2. Audio graph. Capture runs at the device rate (Firefox-safe) and resamples in the worklet.
      const captureContext = new AudioContext();
      await captureContext.audioWorklet.addModule(captureWorkletUrl);
      const playback = await createPlayback(DEFAULT_OUTPUT_SAMPLE_RATE, setIsSpeaking);
      audioRef.current = {
        stream,
        captureContext,
        playbackContext: playback.context,
        playbackNode: playback.node,
      };

      // 3. WebSocket to the agent.
      const connection = await connectToAgent({
        onEvent: handleEvent,
        onClose: (event) => {
          if (connectionRef.current && event.code !== 1000) {
            setError(`The connection to the voice agent closed unexpectedly (code ${event.code}).`);
          }
          connectionRef.current = null;
          releaseAudio();
          resetActivity();
          setStatus('idle');
        },
      });
      if (!audioRef.current) {
        connection.close(); // stopped while connecting
        return;
      }
      connectionRef.current = connection;

      // 4. Stream microphone frames once the socket is open.
      const captureNode = new AudioWorkletNode(captureContext, 'capture-processor', {
        processorOptions: { targetSampleRate: INPUT_SAMPLE_RATE, frameSamples: FRAME_SAMPLES },
      });
      captureNode.port.onmessage = (event: MessageEvent<ArrayBuffer>) => connection.sendAudio(event.data);
      captureContext.createMediaStreamSource(stream).connect(captureNode);
      setStatus('active');
    } catch (cause) {
      stop();
      const message = cause instanceof Error ? cause.message : String(cause);
      setError(message.includes('Permission') ? 'Allow microphone access to talk to the assistant.' : message);
    }
  }, [handleEvent, releaseAudio, resetActivity, stop]);

  const sendText = useCallback((text: string) => {
    const connection = connectionRef.current;
    if (!connection?.isOpen()) return;
    connection.sendText(text);
    const id = `text-${crypto.randomUUID()}`;
    setTurns((previous) => [
      ...previous,
      { id, role: 'user', text, timestamp: new Date(), final: true, interrupted: false },
    ]);
  }, []);

  // Release the microphone and socket when the component unmounts.
  useEffect(() => stop, [stop]);

  return {
    status,
    turns,
    isGenerating,
    awaitingTranscript,
    isSpeaking,
    activity,
    notice,
    error,
    start,
    stop,
    sendText,
    clearError: useCallback(() => setError(null), []),
    clearNotice: useCallback(() => setNotice(null), []),
  };
}
