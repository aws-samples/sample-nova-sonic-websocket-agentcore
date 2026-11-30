/**
 * WebSocket connection to the voice agent.
 *
 * Cloud: connects to AgentCore Runtime with a SigV4-presigned URL, signed with temporary
 * credentials from the Cognito Identity Pool.
 * Local dev: connects through the Vite proxy to the agent on localhost.
 *
 * Wire protocol (JSON text frames), see agent/strands_agent.py:
 *   client -> agent  { type: 'audio', audio: <base64 PCM16> } | { type: 'text', text }
 *   agent -> client  Strands Bidi output events (bidi_*)
 */

import { Sha256 } from '@aws-crypto/sha256-js';
import { HttpRequest } from '@smithy/protocol-http';
import { SignatureV4 } from '@smithy/signature-v4';
import { getAWSCredentials } from './aws-credentials';

const DEBUG = import.meta.env.VITE_WS_DEBUG === 'true';
const log = (...args: unknown[]) => {
  if (DEBUG) console.log(...args);
};

export type Role = 'user' | 'assistant';

/** Agent events the frontend handles. Other bidi_* events are ignored. */
export type AgentEvent =
  | { type: 'bidi_connection_start'; connection_id: string; model: string }
  | { type: 'bidi_connection_restart'; reason: 'timeout' | 'scheduled'; turn_interrupted: boolean }
  | { type: 'bidi_connection_stop'; connection_id: string; reason: string }
  | { type: 'bidi_response_start'; response_id: string }
  | { type: 'bidi_response_stop'; response_id: string }
  | { type: 'bidi_audio_delta'; audio: string; format: string; sample_rate: number; content_id: string }
  | { type: 'bidi_transcript_start'; role: Role; content_id: string }
  | { type: 'bidi_transcript_delta'; role: Role; content_id: string; delta: string }
  | { type: 'bidi_transcript_block'; role: Role; content_id: string; transcript: string }
  | { type: 'bidi_barge_in' }
  | { type: 'bidi_tool_use_blocks'; tools: string[] }
  | { type: 'bidi_usage'; input_tokens: number; output_tokens: number; total_tokens: number };

export interface AgentConnection {
  sendAudio: (pcm: ArrayBuffer) => void;
  sendText: (text: string) => void;
  close: () => void;
  isOpen: () => boolean;
  sessionId: string;
}

export interface ConnectOptions {
  onEvent: (event: AgentEvent) => void;
  onClose: (event: CloseEvent) => void;
}

/** AgentCore requires session IDs of at least 33 characters; a UUID has 36. */
const generateSessionId = (): string => crypto.randomUUID();

async function buildWebSocketUrl(sessionId: string): Promise<string> {
  if (import.meta.env.VITE_LOCAL_DEV === 'true') {
    // VITE_AGENT_RUNTIME_URL is a relative path (for example /api/ws) proxied by Vite.
    const path = import.meta.env.VITE_AGENT_RUNTIME_URL || '/api/ws';
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws';
    return `${scheme}://${window.location.host}${path}`;
  }

  const agentRuntimeArn = import.meta.env.VITE_AGENT_RUNTIME_ARN;
  if (!agentRuntimeArn) throw new Error('VITE_AGENT_RUNTIME_ARN is not configured');
  const region = import.meta.env.VITE_REGION || 'us-east-1';

  const credentials = await getAWSCredentials();
  const hostname = `bedrock-agentcore.${region}.amazonaws.com`;
  const request = new HttpRequest({
    method: 'GET',
    protocol: 'https:',
    hostname,
    path: `/runtimes/${encodeURIComponent(agentRuntimeArn)}/ws`,
    query: {
      qualifier: 'DEFAULT',
      'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
    },
    headers: { host: hostname },
  });

  const signer = new SignatureV4({ service: 'bedrock-agentcore', region, credentials, sha256: Sha256 });
  const signed = await signer.presign(request, { expiresIn: 300 });

  const query = Object.entries(signed.query ?? {})
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');
  return `wss://${signed.hostname}${signed.path}?${query}`;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000; // stay well below the argument limit of String.fromCharCode
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

export async function connectToAgent({ onEvent, onClose }: ConnectOptions): Promise<AgentConnection> {
  const sessionId = generateSessionId();
  log('[ws] session', `****${sessionId.slice(-4)}`);
  const ws = new WebSocket(await buildWebSocketUrl(sessionId));

  const send = (message: object) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
  };

  ws.onmessage = (message) => {
    try {
      const event = JSON.parse(message.data) as AgentEvent;
      if (event.type !== 'bidi_audio_delta') log('[ws] <-', event.type, event);
      onEvent(event);
    } catch (error) {
      console.error('[ws] could not parse agent message', error);
    }
  };

  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error('Could not connect to the voice agent.'));
  });
  ws.onerror = () => console.error('[ws] connection error');
  ws.onclose = (event) => {
    log('[ws] closed', event.code, event.reason);
    onClose(event);
  };

  return {
    sendAudio: (pcm) => send({ type: 'audio', audio: arrayBufferToBase64(pcm) }),
    sendText: (text) => send({ type: 'text', text }),
    close: () => ws.close(1000),
    isOpen: () => ws.readyState === WebSocket.OPEN,
    sessionId,
  };
}
