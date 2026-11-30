# Deployment Guide

This guide covers manual deployment, updating the agent, upgrading from the container-based version, and cleanup.

## Table of Contents

- [Quick Deployment](#quick-deployment)
- [How the Agent Is Packaged](#how-the-agent-is-packaged)
- [Manual Deployment](#manual-deployment)
- [Updating the Agent](#updating-the-agent)
- [Upgrading from the Container-Based Version](#upgrading-from-the-container-based-version)
- [Deployment Troubleshooting](#deployment-troubleshooting)
- [Cleanup](#cleanup)

---

## Quick Deployment

**Windows (PowerShell):**
```powershell
.\deploy-all.ps1
```

**macOS/Linux (Bash):**
```bash
chmod +x deploy-all.sh scripts/build-frontend.sh
./deploy-all.sh
```

**Time:** about 5 minutes for a first deployment. Most of it is CloudFront; the agent itself deploys in under a minute.

---

## How the Agent Is Packaged

The agent uses AgentCore Runtime **direct code deployment**: a zip with the code and its dependencies runs on the managed Python 3.13 runtime (Amazon Linux 2023, arm64). There is no Dockerfile, container registry, or build pipeline.

`scripts/package_agent.py` builds the zip. CDK runs it automatically while synthesizing the runtime stack, so `cdk deploy` is all you need. It:

1. Installs `agent/requirements.txt` as arm64 Linux wheels with `uv pip install --python-platform aarch64-manylinux2014 --only-binary :all:`. This works on Windows, macOS, and Linux without Docker.
2. Adds `agent/strands_agent.py` at the root of the zip. It's the runtime entry point.
3. Writes POSIX permissions into the zip (644 for files, 755 for directories and native libraries). AgentCore can't read files that a Windows zip tool leaves without permissions.
4. Uses fixed timestamps, so the same inputs always produce the same zip.

The package is about 44 MB zipped and 113 MB unzipped; the AgentCore limits are 250 MB and 750 MB. CDK rebuilds and redeploys it only when files in `agent/` change.

To build the zip by hand, for example to inspect it:

```bash
uv run --no-project python scripts/package_agent.py agent/dist/deployment_package.zip
```

---

## Manual Deployment

### Prerequisites

- AWS CLI v2.31.13 or later
- Node.js 22+
- [uv](https://docs.astral.sh/uv/) (packages the agent)
- AWS credentials configured
- Target region supports AgentCore ([check availability](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html))

Stack names end with your region, for example `AgentCoreNovaSonicBidiRuntime-us-east-1`. Replace `<region>` in the commands below.

### Step 1: Bootstrap CDK (one-time setup)

```bash
cd cdk
npm install
npx cdk bootstrap
```

CDK synthesizes every stack on each command, so `frontend/dist` must exist. If you haven't built the frontend yet, create a placeholder:

```bash
mkdir -p ../frontend/dist && echo "<html></html>" > ../frontend/dist/index.html
```

### Step 2: Deploy the Authentication Stack

```bash
npx cdk deploy AgentCoreNovaSonicBidiAuth-<region>
```

Creates the Cognito User Pool, its app client, the Identity Pool, and the IAM role for signed-in users. That role can only invoke this sample's runtime.

### Step 3: Deploy the Runtime Stack

```bash
npx cdk deploy AgentCoreNovaSonicBidiRuntime-<region>
```

Packages the agent, uploads the zip as a CDK asset, and creates:
- The AgentCore Runtime `nova_sonic_voice_agent` (Python 3.13, entry point `strands_agent.py`, HTTP protocol with the `/ws` WebSocket, IAM SigV4 inbound auth)
- Its execution role: read access to this zip only, Nova Sonic invocation, CloudWatch Logs, X-Ray, and AgentCore workload identity

**Time:** under a minute.

### Step 4: Build and Deploy the Frontend Stack

The frontend build needs the Cognito IDs and the runtime ARN.

**Windows (PowerShell), from the repository root:**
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

**macOS/Linux (Bash), from the repository root:**
```bash
R=$(aws configure get region)
out() { aws cloudformation describe-stacks --stack-name "$1-$R" --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue" --output text --no-cli-pager; }
./scripts/build-frontend.sh \
  "$(out AgentCoreNovaSonicBidiAuth UserPoolId)" \
  "$(out AgentCoreNovaSonicBidiAuth UserPoolClientId)" \
  "$(out AgentCoreNovaSonicBidiAuth IdentityPoolId)" \
  "$(out AgentCoreNovaSonicBidiRuntime AgentRuntimeArn)" \
  "$R"
cd cdk
npx cdk deploy "AgentCoreNovaSonicBidiFrontend-$R"
```

Creates a private S3 bucket and a CloudFront distribution with Origin Access Control, and uploads the app.

### Step 5: Get Your Application URL

```bash
aws cloudformation describe-stacks --stack-name AgentCoreNovaSonicBidiFrontend-<region> --query "Stacks[0].Outputs[?OutputKey=='WebsiteUrl'].OutputValue" --output text --no-cli-pager
```

### Optional: Create Users Yourself

Self-sign-up is on by default. To add a user without the sign-up flow (Cognito emails a temporary password; the app asks for a new one at first sign-in):

```bash
aws cognito-idp admin-create-user --user-pool-id <UserPoolId> --username user@example.com \
  --user-attributes Name=email,Value=user@example.com Name=email_verified,Value=true \
  --desired-delivery-mediums EMAIL
```

---

## Updating the Agent

1. Edit `agent/strands_agent.py` (tools, system prompt) or `agent/requirements.in` (dependencies).
2. If you changed dependencies, regenerate the pinned file:
   ```bash
   cd agent
   uv pip compile requirements.in --universal --python-version 3.13 -o requirements.txt
   ```
3. Redeploy only the runtime stack:
   ```bash
   cd cdk
   npx cdk deploy AgentCoreNovaSonicBidiRuntime-<region>
   ```

CDK rebuilds the zip and AgentCore Runtime switches to the new version in under a minute. The runtime ARN doesn't change, so you don't need to rebuild the frontend.

Every package must have an arm64 Linux wheel (`--only-binary :all:`). If a dependency only ships as source, packaging fails with a clear uv error; choose a version that has wheels.

### Change Runtime Settings

Model, voice, sample rates, and Bedrock region are environment variables in `cdk/lib/runtime-stack.ts`. See [CUSTOMIZATION.md](CUSTOMIZATION.md#agent-customization).

### Updating the Frontend

Edit `frontend/src`, then repeat [Step 4](#step-4-build-and-deploy-the-frontend-stack).

---

## Upgrading from the Container-Based Version

Earlier versions of this sample built a container image with CodeBuild and used a fourth stack, `AgentCoreNovaSonicBidiInfra-<region>` (ECR repository, CodeBuild project, source bucket, execution role).

AgentCore can't change an existing runtime from a container image to a code zip ("Agent artifact type cannot be updated"), so the code-based runtime uses a new name, `nova_sonic_voice_agent`, and gets a new ARN. `deploy-all` handles the upgrade:

1. Updates the Auth stack so signed-in users can invoke the new runtime.
2. Updates the Frontend stack first, to drop its old CloudFormation reference to the runtime ARN.
3. Creates the new runtime and deletes the old one.
4. Deletes the `AgentCoreNovaSonicBidiInfra-<region>` stack.
5. Rebuilds and redeploys the frontend with the new runtime ARN.

Cognito users are kept. If you upgrade by hand, follow the same order.

---

## Deployment Troubleshooting

### Stack Deployment Failed

```bash
aws cloudformation describe-stack-events --stack-name <stack-name> --max-items 20 --query "StackEvents[?contains(ResourceStatus,'FAILED')].[LogicalResourceId,ResourceStatusReason]" --no-cli-pager
```

### Packaging Failed

- `uv: command not found`: install [uv](https://docs.astral.sh/uv/getting-started/installation/).
- `No solution found ... only-binary`: a dependency has no arm64 Linux wheel for Python 3.13. Pin a version that does.
- `Package exceeds AgentCore limits`: the zip is over 250 MB zipped or 750 MB unzipped. Remove unused dependencies.

### Runtime Created but Connections Fail

The runtime logs show the agent's output, including startup errors:

```bash
aws logs tail "/aws/bedrock-agentcore/runtimes/<runtime-id>-DEFAULT" --follow --no-cli-pager
```

Each session should log `starting voice agent on 0.0.0.0:8080`. If it shows `127.0.0.1`, the `AGENT_HOST` environment variable is missing from the runtime stack. See also [TROUBLESHOOTING.md](TROUBLESHOOTING.md#websocket-connection-errors).

### Windows: "EPERM: operation not permitted, rename ... cdk.out"

A previous CDK run still holds files in the output folder. Use a fresh output directory, as `deploy-all` does:

```powershell
npx cdk deploy <stack-name> --output "cdk.out.$(Get-Date -Format yyyyMMddHHmmss)"
```

---

## Cleanup

Delete the stacks in reverse order:

```bash
cd cdk
npx cdk destroy AgentCoreNovaSonicBidiFrontend-<region>
npx cdk destroy AgentCoreNovaSonicBidiRuntime-<region>
npx cdk destroy AgentCoreNovaSonicBidiAuth-<region>
```

This deletes the Cognito User Pool and all user accounts.

Resources that stay behind:
- CloudWatch log groups for the runtime (`/aws/bedrock-agentcore/runtimes/...`)
- The agent zip in the CDK bootstrap bucket (`cdk-hnb659fds-assets-<account>-<region>`), shared with other CDK apps in the account
