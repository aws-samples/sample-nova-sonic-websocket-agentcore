# Customization Guide

How to change the voice agent's UI, voice, and tools.

## Table of Contents

- [About the UI](#about-the-ui)
- [UI Customization](#ui-customization)
- [Agent Customization](#agent-customization)
- [Testing Your Changes](#testing-your-changes)

---

## About the UI

The frontend is a single page (`frontend/src/App.tsx`) built with the [Cloudscape Design System](https://cloudscape.design/), following its [generative AI chat pattern](https://cloudscape.design/gen-ai/patterns/generative-ai-chat/):

| Element | Cloudscape component | Where |
|---------|----------------------|-------|
| Messages | `ChatBubble` (`@cloudscape-design/chat-components`) | `TurnBubble` in `App.tsx` |
| Author identity | `Avatar` (user initials, `gen-ai` assistant icon, `loading` state) | `TurnBubble` and the "Generating a response" bubble |
| Copy action | `ButtonGroup` with `icon-copy-to-clipboard` | `actions` of assistant bubbles |
| Suggested prompts | `SupportPromptGroup` | `SUPPORT_PROMPTS` in `App.tsx` |
| Status | `LiveRegion` + `LoadingBar variant="gen-ai"` | Microphone bar in the container footer |
| Layout | `TopNavigation`, `AppLayout`, `ContentLayout`, `Container` | `App.tsx` |
| Light and dark mode | `applyMode` (`@cloudscape-design/global-styles`) | Top navigation toggle |

Audio and conversation state live in `frontend/src/hooks/useVoiceAgent.ts`. The UI only reads its state (`turns`, `isGenerating`, `isSpeaking`, `activity`) and calls `start`, `stop`, and `sendText`.

---

## UI Customization

### Change the suggested prompts

Edit `SUPPORT_PROMPTS` in `frontend/src/App.tsx`. Choosing a prompt sends it as text into the live voice session, and the assistant answers out loud:

```tsx
const SUPPORT_PROMPTS = [
  { id: 'calc', text: "What's 25 times 4?" },
  { id: 'weather', text: "What's the weather in Paris?" },
  { id: 'time', text: 'What time is it in Tokyo?' },
];
```

Keep prompts short and phrased the way a user would say them.

### Style with design tokens

Use [design tokens](https://cloudscape.design/foundation/visual-foundation/design-tokens/) instead of hex colors, so custom elements follow light and dark mode:

```tsx
import * as tokens from '@cloudscape-design/design-tokens';

<div style={{ borderTop: `1px solid ${tokens.colorBorderDividerDefault}`, padding: tokens.spaceScaledS }} />
```

The microphone bar in `App.tsx` is an example of a custom element styled only with tokens.

### Change the visual mode default

`preferredMode()` in `App.tsx` uses the saved choice, then the operating system's `prefers-color-scheme`. Return `Mode.Light` or `Mode.Dark` to force one.

### Add actions to assistant messages

Assistant bubbles have a `ButtonGroup` in their `actions` slot. To add thumbs up and down feedback, add `icon-toggle-button` items and handle `onItemClick`. Follow the [feedback guidelines](https://cloudscape.design/gen-ai/patterns/generative-ai-chat/) and send the feedback somewhere you can read it.

### Writing guidelines

Cloudscape UI text uses sentence case, no ellipsis or exclamation points, and device-independent verbs ("choose", not "click"). Loading text follows the "Generating a response" format.

---

## Agent Customization

All agent settings are environment variables read by `agent/strands_agent.py`. For the cloud deployment, set them in `environmentVariables` in `cdk/lib/runtime-stack.ts`.

| Variable | Default | Notes |
|----------|---------|-------|
| `MODEL_ID` | `amazon.nova-2-5-sonic` | Use `amazon.nova-2-sonic-v1:0` for Nova 2 Sonic |
| `BEDROCK_REGION` | `us-east-1` | Must offer the model |
| `VOICE` | `tiffany` | See [Nova Sonic voices and languages](https://docs.aws.amazon.com/nova/latest/nova2-userguide/sonic-language-support.html) |
| `INPUT_SAMPLE_RATE` | `16000` | Must match `INPUT_SAMPLE_RATE` in `useVoiceAgent.ts` |
| `OUTPUT_SAMPLE_RATE` | `24000` | 8000, 16000 or 24000; the browser adapts to the rate it receives |
| `LOG_LEVEL` | `INFO` | Python logging level |

### Change the system prompt

Edit `SYSTEM_PROMPT` in `agent/strands_agent.py`. Keep answers short for speech, and keep the instruction not to guess tool values: Nova 2.5 Sonic calls tools asynchronously and can keep talking while a tool runs.

### Add a tool

```python
@tool
async def get_order_status(order_id: str) -> str:
    """Look up the status of an order.

    Args:
        order_id: The order number the user gives.
    """
    ...
    return f"Order {order_id} has shipped."

TOOLS = [calculate_expression, get_weather, get_current_time, end_conversation, get_order_status]
```

Use `async def` for network calls so the conversation stays responsive. The docstring is the tool description the model sees. Add any new package to `agent/requirements.in`, then run `uv pip compile requirements.in --universal --python-version 3.13 -o requirements.txt` in `agent/`.

---

## Testing Your Changes

### Local development

```powershell
.\dev-local.ps1   # or ./dev-local.sh
```

The frontend hot-reloads at `https://localhost:5173`. Restart the script after changing agent code. `https://localhost:5173/debug.html` shows every WebSocket event.

To test the agent without a microphone:

```bash
cd agent
uv run --no-project --with websockets python tests/smoke_test.py "What's 25 times 4?"
```

Check types before deploying:

```bash
cd frontend && npm run typecheck
```

### Build and deploy

`deploy-all.ps1` / `deploy-all.sh` rebuild and deploy everything. To redeploy only the frontend:

```powershell
$r = aws configure get region
function Out($stack, $key) { aws cloudformation describe-stacks --stack-name "$stack-$r" --query "Stacks[0].Outputs[?OutputKey=='$key'].OutputValue" --output text --no-cli-pager }
.\scripts\build-frontend.ps1 `
  -UserPoolId (Out AgentCoreNovaSonicBidiAuth UserPoolId) `
  -UserPoolClientId (Out AgentCoreNovaSonicBidiAuth UserPoolClientId) `
  -IdentityPoolId (Out AgentCoreNovaSonicBidiAuth IdentityPoolId) `
  -AgentRuntimeArn (Out AgentCoreNovaSonicBidiRuntime AgentRuntimeArn) `
  -Region $r
cd cdk
npx cdk deploy "AgentCoreNovaSonicBidiFrontend-$r"
```

---

## Resources

- [Cloudscape components](https://cloudscape.design/components/)
- [Cloudscape generative AI patterns](https://cloudscape.design/gen-ai/patterns/)
- [Cloudscape documentation for AI tools (llms.txt)](https://cloudscape.design/llms.txt)
- [Strands Bidi tools](https://strandsagents.com/docs/user-guide/sdk/bidi/tools/)
