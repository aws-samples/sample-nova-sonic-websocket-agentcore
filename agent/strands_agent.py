"""Nova 2.5 Sonic voice agent served over WebSocket for Amazon Bedrock AgentCore Runtime.

Browser <-> agent wire protocol (JSON text frames):

Client -> agent
    {"type": "audio", "audio": "<base64 16-bit mono PCM at INPUT_SAMPLE_RATE>"}
    {"type": "text", "text": "What's 25 times 4?"}

Agent -> client
    Strands Bidi output events (``bidi_*``), serialized as JSON. The frontend uses
    bidi_audio_delta, bidi_transcript_delta, bidi_transcript_block, bidi_barge_in,
    bidi_response_start/stop, bidi_tool_use_blocks, bidi_usage, bidi_connection_*.
"""

import ast
import base64
import binascii
import json
import logging
import math
import operator
import os
import urllib.parse
import urllib.request
import warnings
from datetime import datetime, timezone
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

# AgentCore's managed Python is built against AWS-LC instead of OpenSSL; TLS works, but urllib3
# (used by boto3) warns about it on import. Hide that one warning before boto3 is imported.
warnings.filterwarnings("ignore", message="urllib3 v2 only supports OpenSSL")

from fastapi import FastAPI, WebSocket, WebSocketDisconnect  # noqa: E402
from starlette.websockets import WebSocketState  # noqa: E402
from strands import ToolContext, tool  # noqa: E402
from strands.bidi.agent import BidiAgent  # noqa: E402
from strands.bidi.models import BedrockNovaSonicModel  # noqa: E402
from strands.bidi.types import AudioDelta, BidiAgentInput, BidiOutputEvent  # noqa: E402

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------
MODEL_ID = os.getenv("MODEL_ID", "amazon.nova-2-5-sonic")
# BEDROCK_REGION controls where Nova Sonic model calls are made. Nova 2.5 Sonic is
# available in select regions only, see
# https://docs.aws.amazon.com/bedrock/latest/userguide/models-regions.html
BEDROCK_REGION = os.getenv("BEDROCK_REGION", "us-east-1")
VOICE = os.getenv("VOICE", "tiffany")
INPUT_SAMPLE_RATE = int(os.getenv("INPUT_SAMPLE_RATE", "16000"))
OUTPUT_SAMPLE_RATE = int(os.getenv("OUTPUT_SAMPLE_RATE", "24000"))
LOG_LEVEL = os.getenv("LOG_LEVEL", "INFO").upper()
# Local development listens on loopback only. AgentCore Runtime sets AGENT_HOST=0.0.0.0 so the
# service can reach port 8080 inside the session's isolated microVM.
AGENT_HOST = os.getenv("AGENT_HOST", "127.0.0.1")

# Largest accepted audio frame from the browser (base64 characters). The frontend
# sends ~64 ms frames (about 2.7 KB); this bound rejects abusive payloads.
MAX_AUDIO_B64_CHARS = 256 * 1024
MAX_TEXT_CHARS = 2000

SYSTEM_PROMPT = (
    "You are a friendly voice assistant. You can do calculations, look up the current "
    "weather for a city, and tell the current date and time. Keep answers short and "
    "natural for a spoken conversation, usually one to three sentences. Never guess a "
    "value that a tool provides: if a tool result has not arrived yet, say you are "
    "checking and give the answer once the result arrives. When the user says goodbye "
    "or asks to stop, call the end_conversation tool."
)

logging.basicConfig(level=LOG_LEVEL, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("voice_agent")

app = FastAPI()


# ---------------------------------------------------------------------------
# Tools
# ---------------------------------------------------------------------------
_BINARY_OPERATORS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
_UNARY_OPERATORS = {ast.UAdd: operator.pos, ast.USub: operator.neg}
_MAX_EXPONENT = 100
_MAX_MAGNITUDE = 1e100


def _evaluate(node: ast.AST) -> float | int:
    """Evaluate a parsed arithmetic expression without using eval()."""
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)) and not isinstance(node.value, bool):
        return node.value
    if isinstance(node, ast.BinOp) and type(node.op) in _BINARY_OPERATORS:
        left, right = _evaluate(node.left), _evaluate(node.right)
        if isinstance(node.op, ast.Pow) and abs(right) > _MAX_EXPONENT:
            raise ValueError("exponent is too large")
        result = _BINARY_OPERATORS[type(node.op)](left, right)
    elif isinstance(node, ast.UnaryOp) and type(node.op) in _UNARY_OPERATORS:
        result = _UNARY_OPERATORS[type(node.op)](_evaluate(node.operand))
    else:
        raise ValueError(f"unsupported expression element: {type(node).__name__}")
    if isinstance(result, complex) or (isinstance(result, float) and not math.isfinite(result)):
        raise ValueError("result is not a real finite number")
    if abs(result) > _MAX_MAGNITUDE:
        raise ValueError("result is too large")
    return result


@tool
def calculate_expression(expression: str) -> str:
    """Evaluate an arithmetic expression.

    Supports + - * / // % ** and parentheses.

    Args:
        expression: The expression to evaluate, for example "25 * 4" or "(3 + 5) / 2".
    """
    try:
        result = _evaluate(ast.parse(expression, mode="eval").body)
    except (SyntaxError, ValueError, ZeroDivisionError, OverflowError) as error:
        return f"I couldn't calculate that: {error}."
    if isinstance(result, float) and result.is_integer():
        result = int(result)
    return f"The result is {result}."


_WEATHER_CODES = {
    0: "clear sky",
    1: "mainly clear",
    2: "partly cloudy",
    3: "overcast",
    45: "fog",
    48: "freezing fog",
    51: "light drizzle",
    53: "drizzle",
    55: "heavy drizzle",
    61: "light rain",
    63: "rain",
    65: "heavy rain",
    71: "light snow",
    73: "snow",
    75: "heavy snow",
    80: "rain showers",
    81: "heavy rain showers",
    82: "violent rain showers",
    95: "thunderstorms",
    96: "thunderstorms with hail",
    99: "thunderstorms with heavy hail",
}


def _get_json(url: str) -> dict[str, Any]:
    request = urllib.request.Request(url, headers={"User-Agent": "nova-sonic-agentcore-sample/2.0"})
    with urllib.request.urlopen(request, timeout=5) as response:  # noqa: S310 - fixed https host
        return json.loads(response.read())


@tool
def get_weather(city: str) -> str:
    """Get the current weather for a city using the free Open-Meteo API.

    Args:
        city: City name, for example "Paris" or "Seattle".
    """
    city = city.strip()[:100]
    if not city:
        return "Tell me which city you want the weather for."
    try:
        query = urllib.parse.urlencode({"name": city, "count": 1, "format": "json"})
        places = _get_json(f"https://geocoding-api.open-meteo.com/v1/search?{query}").get("results") or []
        if not places:
            return f"I couldn't find a city called {city}."
        place = places[0]
        query = urllib.parse.urlencode(
            {
                "latitude": place["latitude"],
                "longitude": place["longitude"],
                "current": "temperature_2m,apparent_temperature,weather_code,wind_speed_10m",
                "timezone": "auto",
            }
        )
        current = _get_json(f"https://api.open-meteo.com/v1/forecast?{query}")["current"]
    except Exception:
        logger.exception("weather lookup failed for city=<%s>", city)
        return "The weather service isn't responding right now."
    conditions = _WEATHER_CODES.get(current.get("weather_code"), "unknown conditions")
    return (
        f"In {place['name']}, {place.get('country', '')}: {conditions}, "
        f"{current['temperature_2m']}°C (feels like {current['apparent_temperature']}°C), "
        f"wind {current['wind_speed_10m']} km/h."
    )


@tool
def get_current_time(timezone_name: str = "UTC") -> str:
    """Get the current date and time.

    Args:
        timezone_name: IANA time zone, for example "Europe/Paris" or "America/New_York". Defaults to UTC.
    """
    try:
        zone = ZoneInfo(timezone_name)
    except (ZoneInfoNotFoundError, ValueError):
        zone, timezone_name = timezone.utc, "UTC"
    now = datetime.now(zone)
    return f"It is {now:%A %d %B %Y, %H:%M} in {timezone_name}."


@tool(context=True)
def end_conversation(tool_context: ToolContext) -> str:
    """End the conversation when the user says goodbye or asks to stop."""
    tool_context.agent.cancel()
    return "Ending the conversation."


TOOLS = [calculate_expression, get_weather, get_current_time, end_conversation]


# ---------------------------------------------------------------------------
# WebSocket <-> BidiAgent adapters
# ---------------------------------------------------------------------------
def _create_model() -> BedrockNovaSonicModel:
    return BedrockNovaSonicModel(
        model_id=MODEL_ID,
        region=BEDROCK_REGION,
        voice=VOICE,
        audio={
            "input": {"sample_rate": INPUT_SAMPLE_RATE},
            "output": {"sample_rate": OUTPUT_SAMPLE_RATE},
        },
    )


class WebSocketInput:
    """Reads browser messages and converts them to BidiAgent input."""

    def __init__(self, websocket: WebSocket) -> None:
        self._websocket = websocket

    async def __call__(self) -> BidiAgentInput:
        while True:
            message = await self._websocket.receive_json()
            if not isinstance(message, dict):
                continue
            kind = message.get("type")
            if kind == "audio":
                audio = message.get("audio")
                if not isinstance(audio, str) or not audio or len(audio) > MAX_AUDIO_B64_CHARS:
                    logger.warning("dropping invalid audio frame")
                    continue
                try:
                    pcm = base64.b64decode(audio, validate=True)
                except (binascii.Error, ValueError):
                    logger.warning("dropping audio frame with invalid base64")
                    continue
                return AudioDelta(format="pcm", source={"bytes": pcm})
            if kind == "text":
                text = message.get("text")
                if isinstance(text, str) and text.strip():
                    return text.strip()[:MAX_TEXT_CHARS]
            logger.debug("ignoring client message type=<%s>", kind)


class WebSocketOutput:
    """Forwards JSON-safe Strands Bidi events to the browser."""

    def __init__(self, websocket: WebSocket) -> None:
        self._websocket = websocket

    async def __call__(self, event: BidiOutputEvent) -> None:
        event_type = event.get("type") if isinstance(event, dict) else None
        if not isinstance(event_type, str) or not event_type.startswith("bidi_"):
            return  # internal events such as tool streams and history messages
        if event_type == "bidi_tool_use_blocks":
            payload: dict[str, Any] = {"type": event_type, "tools": [use.get("name") for use in event["tool_uses"]]}
        elif event_type == "bidi_connection_restart":
            payload = {"type": event_type, "reason": event["reason"], "turn_interrupted": event["turn_interrupted"]}
        else:
            payload = dict(event)
        if self._websocket.client_state == WebSocketState.CONNECTED:
            await self._websocket.send_text(json.dumps(payload, default=str))


# ---------------------------------------------------------------------------
# HTTP endpoints
# ---------------------------------------------------------------------------
@app.get("/ping")
async def ping() -> dict[str, Any]:
    """Health check required by AgentCore Runtime."""
    return {"status": "Healthy", "time_of_last_update": int(datetime.now().timestamp())}


@app.websocket("/ws")
async def voice_chat(websocket: WebSocket) -> None:
    """Run one bidirectional voice conversation for the lifetime of the WebSocket."""
    await websocket.accept()
    logger.info("websocket connection accepted")
    agent = BidiAgent(model=_create_model(), tools=TOOLS, system_prompt=SYSTEM_PROMPT)
    try:
        # run() stops the agent and streams when it returns or fails.
        await agent.run(inputs=[WebSocketInput(websocket)], outputs=[WebSocketOutput(websocket)])
        logger.info("conversation ended by the agent")
    except WebSocketDisconnect:
        logger.info("client disconnected")
    except Exception:
        logger.exception("voice chat failed")
    finally:
        if websocket.client_state == WebSocketState.CONNECTED:
            try:
                await websocket.close(code=1000)
            except (RuntimeError, WebSocketDisconnect):
                pass  # client already went away


if __name__ == "__main__":
    import uvicorn

    logger.info(
        "starting voice agent on %s:8080 model=%s bedrock_region=%s voice=%s audio_in=%sHz audio_out=%sHz",
        AGENT_HOST,
        MODEL_ID,
        BEDROCK_REGION,
        VOICE,
        INPUT_SAMPLE_RATE,
        OUTPUT_SAMPLE_RATE,
    )
    uvicorn.run(app, host=AGENT_HOST, port=8080)
