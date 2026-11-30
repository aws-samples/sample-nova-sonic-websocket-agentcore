"""End-to-end smoke test for the local voice agent, no microphone needed.

Start the agent (`venv/bin/python strands_agent.py` or dev-local), then run:

    uv run --no-project --with websockets python tests/smoke_test.py "What's 25 times 4?"

The script streams silence (Nova Sonic expects a live audio stream), sends one text
turn, and prints the event counts, tools used, transcripts, and seconds of audio
received. Say "goodbye" to check the end_conversation tool.
"""

import asyncio
import base64
import collections
import json
import sys

import websockets

URL = "ws://127.0.0.1:8080/ws"
SILENCE_FRAME = base64.b64encode(b"\x00\x00" * 1024).decode()  # 64 ms at 16 kHz


async def main(prompt: str) -> int:
    counts: collections.Counter[str] = collections.Counter()
    transcripts: list[tuple[str, str]] = []
    audio_bytes, sample_rate = 0, 0

    async with websockets.connect(URL, max_size=None) as ws:

        async def stream_silence() -> None:
            while True:
                await ws.send(json.dumps({"type": "audio", "audio": SILENCE_FRAME}))
                await asyncio.sleep(0.064)

        silence = asyncio.create_task(stream_silence())
        await asyncio.sleep(1.5)
        await ws.send(json.dumps({"type": "text", "text": prompt}))
        try:
            while True:
                event = json.loads(await asyncio.wait_for(ws.recv(), timeout=20))
                counts[event["type"]] += 1
                if event["type"] == "bidi_audio_delta":
                    audio_bytes += len(base64.b64decode(event["audio"]))
                    sample_rate = event["sample_rate"]
                elif event["type"] == "bidi_transcript_block":
                    transcripts.append((event["role"], event["transcript"]))
                elif event["type"] == "bidi_tool_use_blocks":
                    print("tools:", ", ".join(event["tools"]))
                elif event["type"] == "bidi_connection_stop":
                    print("conversation ended by the agent")
                    break
        except (asyncio.TimeoutError, websockets.ConnectionClosed):
            pass  # no more events
        finally:
            silence.cancel()

    print("events:", dict(counts))
    if audio_bytes:
        print(f"audio: {audio_bytes / 2 / sample_rate:.1f} s at {sample_rate} Hz")
    for role, text in transcripts:
        print(f"{role}: {text}")
    return 0 if transcripts or counts["bidi_connection_stop"] else 1


if __name__ == "__main__":
    sys.exit(asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "What's 25 times 4?")))
