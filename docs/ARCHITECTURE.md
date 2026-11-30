# Architecture Guide

This guide explains the technical architecture, design decisions, and project structure.

## Table of Contents

- [System Architecture](#system-architecture)
- [Stack Architecture](#stack-architecture)
- [Project Structure](#project-structure)
- [Design Decisions](#design-decisions)
- [Request Flow](#request-flow)

---

## System Architecture

### Voice Pipeline

1. **Authentication**: User signs in → Cognito User Pool → Identity Pool exchanges the ID token for temporary AWS credentials
2. **Browser → AgentCore**: The microphone is captured at the device's native rate → a capture AudioWorklet resamples to 16 kHz mono 16-bit PCM in 64 ms frames → a WebSocket with a SigV4-presigned URL sends them to AgentCore
3. **AgentCore → Nova 2.5 Sonic**: The agent converts each frame to a Strands `AudioDelta` → Strands `BidiAgent` streams it to Amazon Nova 2.5 Sonic (`amazon.nova-2-5-sonic`, voice: tiffany)
4. **Nova Sonic → Browser**: The agent forwards Strands Bidi events (24 kHz PCM audio, transcripts, tool use, barge-in) → a playback AudioWorklet plays audio from a ring buffer without gaps
5. **Real-Time Transcripts**: User and assistant speech is transcribed and shown as Cloudscape chat bubbles
6. **Barge-in**: When the user talks over the assistant, Nova Sonic emits `bidi_barge_in` and the playback worklet clears its buffer at once
7. **Tool Execution**: Nova Sonic calls `calculate_expression`, `get_weather` (Open-Meteo), `get_current_time`, and `end_conversation` asynchronously; the conversation continues while tools run
8. **Long conversations**: Nova Sonic caps a model connection at about 8 minutes; Strands restarts it in the background at 7 minutes and carries the conversation over

### WebSocket protocol

The browser and the agent exchange JSON text frames (see the docstring in `agent/strands_agent.py`):

| Direction | Message | Purpose |
|-----------|---------|---------|
| Browser → agent | `{"type": "audio", "audio": "<base64 PCM16>"}` | 64 ms of 16 kHz mono microphone audio |
| Browser → agent | `{"type": "text", "text": "..."}` | Typed input, used by the suggested prompts |
| Agent → browser | `bidi_audio_delta` | Base64 PCM16 speech, with `sample_rate` |
| Agent → browser | `bidi_transcript_delta` / `bidi_transcript_block` | Streaming and final transcripts, keyed by `content_id` and `role` |
| Agent → browser | `bidi_barge_in` | User interrupted: stop playback |
| Agent → browser | `bidi_response_start` / `bidi_response_stop` | Model response boundaries (loading states) |
| Agent → browser | `bidi_tool_use_blocks` | Names of tools being called |
| Agent → browser | `bidi_usage` | Token usage |
| Agent → browser | `bidi_connection_start` / `_restart` / `_stop` | Model connection lifecycle; `_stop` follows `end_conversation` |

The agent validates browser input (frame size, base64, text length) and only forwards JSON-safe `bidi_*` events.

### Architecture Diagram

![Architecture Diagram](../img/architecture_diagram.svg)

---

## Stack Architecture

The application is deployed as three CloudFormation stacks. Each name ends with the deployment region, for example `AgentCoreNovaSonicBidiRuntime-us-east-1`:

| Stack Name | Purpose | Key Resources | Update Frequency |
|------------|---------|---------------|------------------|
| **AgentCoreNovaSonicBidiAuth-&lt;region&gt;** | Authentication | Cognito User Pool, User Pool Client, Identity Pool, Authenticated IAM Role | Rarely (auth config changes) |
| **AgentCoreNovaSonicBidiRuntime-&lt;region&gt;** | Agent runtime with WebSocket | AgentCore Runtime (direct code deployment, Python 3.13), agent code zip asset, execution role | Frequently (agent code updates) |
| **AgentCoreNovaSonicBidiFrontend-&lt;region&gt;** | Web UI | S3 Bucket, CloudFront Distribution, React Voice UI | Frequently (UI updates) |

### Why Three Stacks?

**Separation of Concerns:**
- **Auth stack** contains authentication resources that rarely change (Cognito)
- **Runtime stack** changes when agent code updates, and owns the agent's execution role
- **Frontend stack** changes when UI updates

**Benefits:**
- Independent updates without rebuilding everything
- Faster deployment cycles (only update what changed)
- Easier rollback (rollback specific stack without affecting others)
- Better resource organization and management

---

## Project Structure

```
project-root/
├── agent/                              # Agent runtime code
│   ├── strands_agent.py                # FastAPI WebSocket server + Strands BidiAgent and tools
│   ├── requirements.in                 # Direct Python dependencies (edit this)
│   ├── requirements.txt                # Pinned dependencies (generated with uv pip compile)
│   ├── tests/smoke_test.py             # Scripted WebSocket smoke test, no microphone needed
│   └── venv/                           # Python virtual environment (gitignored)
│
├── cdk/                                # Infrastructure as Code
│   ├── bin/
│   │   └── app.ts                      # CDK app entry point
│   ├── lib/
│   │   ├── auth-stack.ts               # Cognito User Pool, Identity Pool, IAM roles
│   │   ├── runtime-stack.ts            # Agent code asset, execution role, AgentCore runtime
│   │   └── frontend-stack.ts           # CloudFront + S3
│   ├── cdk.json                        # CDK configuration
│   ├── cdk.out/                        # CDK synthesis output (gitignored)
│   ├── tsconfig.json                   # TypeScript configuration
│   ├── package.json                    # CDK dependencies
│   └── node_modules/                   # CDK dependencies (gitignored)
│
├── frontend/                           # React voice UI (Vite)
│   ├── src/
│   │   ├── App.tsx                     # Cloudscape voice UI (chat bubbles, prompts, dark mode)
│   │   ├── favicon.ico                 # Application favicon
│   │   ├── AuthModal.tsx               # Sign in/sign up modal
│   │   ├── hooks/
│   │   │   └── useVoiceAgent.ts        # Mic, playback, WebSocket and transcript state
│   │   ├── audio/
│   │   │   ├── capture-processor.worklet.js   # Resample mic to 16 kHz PCM16 frames
│   │   │   └── playback-processor.worklet.js  # Gapless ring-buffer playback, barge-in clear
│   │   ├── websocket-presigned.ts      # WebSocket protocol and SigV4 presigned URLs
│   │   ├── aws-credentials.ts          # Cognito Identity Pool credential management
│   │   ├── auth.ts                     # Cognito User Pool authentication
│   │   └── main.tsx                    # React entry point
│   ├── index.html                      # HTML entry point
│   ├── debug.html                      # Debug console for local testing
│   ├── vite.config.ts                  # Vite configuration
│   ├── tsconfig.json                   # TypeScript configuration
│   ├── package.json                    # Frontend dependencies (includes AWS SDK)
│   ├── dist/                           # Build output (gitignored)
│   └── node_modules/                   # Frontend dependencies (gitignored)
│
├── docs/                               # Documentation
│   ├── TROUBLESHOOTING.md              # Troubleshooting guide
│   ├── DEPLOYMENT.md                   # Deployment guide
│   ├── ARCHITECTURE.md                 # This file
│   └── CUSTOMIZATION.md                # UI customization guide
│
├── img/                                # Architecture diagrams
│   ├── architecture_diagram.drawio     # Draw.io source file
│   └── architecture_diagram.svg        # Architecture diagram
│
├── scripts/
│   ├── package_agent.py                # Builds the arm64 Python code zip for the agent (uv, no Docker)
│   ├── build-frontend.ps1              # Builds React app with config injection (Windows)
│   └── build-frontend.sh               # Builds React app with config injection (macOS/Linux)
│
├── deploy-all.ps1                      # Full deployment orchestration (Windows)
├── deploy-all.sh                       # Full deployment orchestration (macOS/Linux)
├── dev-local.ps1                       # Local development mode (Windows)
├── dev-local.sh                        # Local development mode (macOS/Linux)
└── README.md                           # Quick start guide
```

---

## Design Decisions

### CDK vs AgentCore CLI

This project uses AWS CDK to replicate the functionality of the AgentCore CLI's `agentcore launch` command.

**AgentCore CLI Approach:**
```bash
# Simple CLI commands handle everything
agentcore configure -e agent.py
agentcore launch
```

**Our CDK Approach:**
```bash
# Infrastructure as Code with same end result
./deploy-all.ps1  # or ./deploy-all.sh
```

**Why CDK Instead of CLI?**
- **Full-stack deployment**: Includes authentication, frontend, and infrastructure
- **Reproducible infrastructure**: Version-controlled, declarative infrastructure
- **Team collaboration**: Shared infrastructure definitions
- **Integration flexibility**: Easy to extend with additional AWS services
- **Production readiness**: Proper IAM roles, security groups, and resource tagging

Both approaches create the same AgentCore runtime, but CDK provides more control over the complete application stack.

### Why Direct Code Deployment?

AgentCore Runtime runs agents either from a container image (ECR) or from a code zip on a managed language runtime (direct code deployment). This sample uses direct code deployment:

- **No build pipeline**: no Dockerfile, ECR repository, CodeBuild project, or build-waiter Lambda
- **Fast updates**: a code change redeploys in under a minute instead of waiting for an image build
- **Managed runtime**: AgentCore patches the Python 3.13 runtime (Amazon Linux 2023, arm64); you keep dependencies up to date
- **Higher session creation rate**: 25 new sessions per second, compared with 1.6 for container deployments
- **WebSocket support**: same contract as containers (`/ws` and `/ping` on port 8080)

`scripts/package_agent.py` builds the zip with uv from arm64 Linux wheels and writes POSIX permissions, so it works from Windows, macOS, or Linux without Docker. CDK runs it as a local bundling step for the runtime stack's code asset.

**Limits and trade-offs:**
- Zip size: 250 MB zipped, 750 MB unzipped (this agent is about 44 MB and 113 MB)
- Every dependency needs a prebuilt arm64 Linux wheel
- Use a container instead if you need system packages or more than 750 MB of dependencies
- An existing runtime can't switch between container and code artifacts; changing type means creating a new runtime

### Why ARM64?

AgentCore natively supports ARM64 architecture, providing:
- **Better performance**: ARM64 processors optimized for AI workloads
- **Cost efficiency**: Lower compute costs compared to x86_64
- **Native support**: No emulation overhead
- **Future-proof**: Industry trend toward ARM architecture

### Why Cognito Identity Pool?

**Authentication Flow:**
1. User signs in with email/password → Cognito User Pool
2. User Pool returns JWT access token
3. Frontend exchanges JWT for AWS credentials → Cognito Identity Pool
4. Identity Pool returns temporary AWS credentials (access key, secret key, session token)
5. Frontend uses credentials to sign WebSocket requests with SigV4

**Benefits:**
- **No API Gateway needed**: Direct WebSocket connection to AgentCore
- **IAM-based authorization**: Leverage AWS IAM for fine-grained permissions
- **Temporary credentials**: Credentials expire automatically (1 hour default)
- **Secure**: No long-lived credentials in browser
- **Scalable**: Cognito handles credential vending at scale

**Alternative approaches:**
- Custom authorizer Lambda (more complex, higher latency)
- API Gateway with Cognito authorizer (adds extra hop)
- Direct IAM credentials (not recommended for browser apps)

---

## Request Flow

### Deployment Flow

The `deploy-all.ps1` script orchestrates the complete deployment:

1. **Verify AWS credentials** (checks AWS CLI configuration)
2. **Check AWS CLI version** (requires v2.31.13+ for AgentCore support)
3. **Check AgentCore availability** (verifies service is available in your configured region)
   and **Nova 2.5 Sonic availability** in `BEDROCK_REGION`, plus that `uv` is installed
4. **Install CDK dependencies** (cdk/node_modules)
5. **Install frontend dependencies** (frontend/node_modules, includes AWS SDK for Cognito Identity and Bedrock AgentCore)
6. **Create placeholder frontend build** (for initial deployment)
7. **Bootstrap CDK environment** (sets up CDK deployment resources in your AWS account/region)
8. **Deploy AgentCoreNovaSonicBidiAuth-&lt;region&gt;** - Creates authentication resources:
    - Cognito User Pool (email/password)
    - User Pool Client for frontend
    - Cognito Identity Pool for AWS credentials
    - Authenticated IAM Role with Bedrock AgentCore permissions
    - Password policy (min 8 chars, uppercase, lowercase, digit)
9. **Deploy AgentCoreNovaSonicBidiRuntime-&lt;region&gt;** - Deploys the agent:
    - Packages the agent and arm64 Python 3.13 dependencies as a zip with uv
    - Uploads the zip as a CDK asset
    - Creates the execution role and the AgentCore Runtime from the zip (under a minute)
    - Uses default IAM SigV4 inbound authentication
10. **Remove the legacy container stack** (AgentCoreNovaSonicBidiInfra-&lt;region&gt;) if it exists from an earlier version
11. **Build frontend with AgentCore ARN and Cognito config, then deploy AgentCoreNovaSonicBidiFrontend-&lt;region&gt;**:
    - Retrieves AgentCore Runtime ARN and Cognito config (User Pool, Identity Pool) from stack outputs
    - Builds React app with injected configuration
    - S3 bucket for static hosting
    - CloudFront distribution with OAC
    - Deploys React app with authentication UI

### Runtime Request Flow

1. User signs in via Cognito User Pool (email verification required)
2. Frontend receives JWT access token from Cognito User Pool
3. Frontend exchanges JWT for AWS credentials via Cognito Identity Pool
4. User initiates voice conversation in React UI
5. Frontend establishes WebSocket connection to AgentCore with SigV4 signing using AWS credentials
6. AgentCore validates IAM credentials (SigV4 signature)
7. AgentCore starts the agent in an isolated microVM for the session
8. Agent processes audio using Strands framework + Amazon Nova 2.5 Sonic
9. Bidirectional audio streaming between browser and agent via WebSocket

---

## Key Components

### 1. Authentication (`AgentCoreNovaSonicBidiAuth` stack)
- **Cognito User Pool** for user management
- Email-based authentication with verification
- Password policy: min 8 chars, uppercase, lowercase, digit
- **Cognito Identity Pool** for AWS credential vending
- **Authenticated IAM Role** with Bedrock AgentCore permissions
- **Frontend integration** via AWS SDK for JavaScript v3
- Sign in/sign up modal with email confirmation flow
- **IAM SigV4 Authentication**: Uses AWS Signature Version 4 for WebSocket authentication (see [AgentCore Authentication Guide](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-authentication.html))

### 2. Agent (`agent/strands_agent.py`)
- Built with Strands Agents `BidiAgent` (`strands.bidi`, GA since Strands 1.6x)
- Uses Amazon Nova 2.5 Sonic (`BedrockNovaSonicModel`, 16 kHz in, 24 kHz out)
- Tools: `calculate_expression` (safe AST arithmetic), `get_weather` (Open-Meteo, no API key), `get_current_time`, `end_conversation`
- FastAPI WebSocket server for real-time voice streaming

### 3. WebSocket Deployment
- ARM64 architecture (native AgentCore support)
- Python 3.13 runtime (Strands' Nova Sonic support needs 3.12+)
- Direct code deployment (zip on the managed Python 3.13 runtime) with WebSocket support
- FastAPI server with bidirectional streaming
- Real-time audio processing with Nova Sonic

### 4. IAM SigV4 Authentication
- Frontend obtains AWS credentials from Cognito Identity Pool
- WebSocket connections signed with AWS Signature Version 4
- Authenticated IAM role grants Bedrock AgentCore permissions
- Credentials automatically refreshed when expired
- Session management handled by AWS SDK

### 5. IAM Permissions
The execution role includes:
- `bedrock:InvokeModel` on Amazon Nova Sonic models only (this action authorizes `InvokeModelWithBidirectionalStream`)
- `s3:GetObject` on this agent's code zip only
- CloudWatch Logs & Metrics
- X-Ray tracing
- AgentCore Identity (workload access tokens)

### 6. Built-in Observability
- **CloudWatch Logs:** `/aws/bedrock-agentcore/runtimes/nova_sonic_voice_agent-*`
- **X-Ray Tracing:** Distributed tracing enabled
- **CloudWatch Metrics:** Custom metrics in `bedrock-agentcore` namespace

---

## Security Architecture

### Authentication & Authorization

**Multi-layer security:**
1. **User authentication**: Cognito User Pool with email verification
2. **Credential vending**: Cognito Identity Pool provides temporary AWS credentials
3. **Request signing**: WebSocket requests signed with SigV4
4. **IAM authorization**: AgentCore validates IAM credentials
5. **Least privilege**: The authenticated role can only invoke this sample's runtime (`runtime/nova_sonic_voice_agent-*`)

### Network Security

- Frontend served via HTTPS (CloudFront)
- WebSocket connections use WSS (secure WebSocket)
- Origin Access Control (OAC) for S3/CloudFront
- No public S3 bucket access

### Runtime Security

- AgentCore Runtime runs in isolated microVMs
- Code stored securely in S3 with encryption
- CloudWatch logs for audit trail

### Credential Management

- Temporary credentials (1 hour expiration)
- Credentials never exposed to browser (managed by AWS SDK)
- Automatic credential refresh
- No long-lived credentials in frontend code

---

## Performance Considerations

### Latency

**WebSocket connection:**
- Direct connection to AgentCore (no API Gateway hop)
- Low-latency bidirectional streaming
- Real-time audio processing

**Cold start:**
- Each session starts its own microVM; the agent is listening within a few seconds
- AgentCore keeps the session's microVM for the length of the WebSocket connection

### Scalability

- AgentCore automatically scales based on demand
- Cognito handles authentication at scale
- CloudFront provides global CDN
- No server management required

### Cost Optimization

- ARM64 architecture reduces compute costs
- Consumption-based pricing (only pay for active processing)
- CloudFront free tier covers light usage
- Cognito free tier covers first 10,000 MAUs

---

## Monitoring & Observability

### CloudWatch Logs

**Runtime logs:**
```bash
/aws/bedrock-agentcore/runtimes/{runtime-id}-DEFAULT
```

**What's logged:**
- Agent startup and initialization
- WebSocket connection events
- Tool execution
- Errors and exceptions
- Model API calls

### CloudWatch Metrics

**Namespace:** `bedrock-agentcore`

**Key metrics:**
- Request count
- Error rate
- Latency (p50, p99)
- Token usage

### X-Ray Tracing

- Distributed tracing enabled by default
- Trace requests across services
- Identify performance bottlenecks
- Debug errors in production

---

## Future Enhancements

Potential improvements to the architecture:

1. **Multi-region deployment**: Deploy to multiple regions for global availability
2. **Custom domain**: Add Route53 and ACM certificate
3. **Advanced monitoring**: CloudWatch alarms, dashboards
4. **Memory integration**: Add AgentCore Memory for persistent context
5. **MFA**: Enable multi-factor authentication in Cognito
6. **Social login**: Add Google/Facebook OAuth
7. **API Gateway**: Add REST API for non-WebSocket clients
8. **CI/CD pipeline**: Automated testing and deployment
