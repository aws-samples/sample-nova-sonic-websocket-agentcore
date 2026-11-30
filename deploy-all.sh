#!/bin/bash
# Deploy Nova Sonic Bidi Voice Agent - Complete Deployment Script

echo -e "\033[0;36m=== Nova Sonic Bidi Voice Agent Deployment ===\033[0m"

# Step 1: Verify AWS credentials
echo -e "\n\033[0;33m[1/11] Verifying AWS credentials...\033[0m"
echo -e "\033[0;90m      (Checking AWS CLI configuration and validating access)\033[0m"

# Check if AWS credentials are configured
CALLER_IDENTITY=$(aws sts get-caller-identity 2>&1)
if [ $? -ne 0 ]; then
    echo -e "\033[0;31mAWS credentials are not configured or have expired\033[0m"
    echo -e "\n\033[0;33mPlease configure AWS credentials using one of these methods:\033[0m"
    echo -e "\033[0;36m  1. Run: aws configure\033[0m"
    echo -e "\033[0;36m  2. Set environment variables: AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY\033[0m"
    echo -e "\033[0;36m  3. Use AWS SSO: aws sso login --profile <profile-name>\033[0m"
    echo -e "\n\033[0;90mFor more info: https://docs.aws.amazon.com/cli/latest/userguide/cli-configure-quickstart.html\033[0m"
    exit 1
fi

# Display current AWS identity
ACCOUNT_ID=$(echo "$CALLER_IDENTITY" | jq -r '.Account')
ARN=$(echo "$CALLER_IDENTITY" | jq -r '.Arn')
echo -e "\033[0;32m      Authenticated as: $ARN\033[0m"
echo -e "\033[0;32m      AWS Account: $ACCOUNT_ID\033[0m"

# Step 2: Check AWS CLI version
echo -e "\n\033[0;33m[2/11] Checking AWS CLI version...\033[0m"
AWS_VERSION=$(aws --version 2>&1)
if [[ $AWS_VERSION =~ aws-cli/([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
    MAJOR=${BASH_REMATCH[1]}
    MINOR=${BASH_REMATCH[2]}
    PATCH=${BASH_REMATCH[3]}
    echo -e "\033[0;90m      Current version: aws-cli/$MAJOR.$MINOR.$PATCH\033[0m"
    
    # Check if version is >= 2.31.13
    if [ "$MAJOR" -gt 2 ] || \
       [ "$MAJOR" -eq 2 -a "$MINOR" -gt 31 ] || \
       [ "$MAJOR" -eq 2 -a "$MINOR" -eq 31 -a "$PATCH" -ge 13 ]; then
        echo -e "\033[0;32m      ✓ AWS CLI version is compatible\033[0m"
    else
        echo -e "\033[0;31m      ❌ AWS CLI version 2.31.13 or later is required\033[0m"
        echo ""
        echo -e "\033[0;33m      AgentCore support was added in AWS CLI v2.31.13 (January 2025)\033[0m"
        echo -e "\033[0;33m      Your current version: aws-cli/$MAJOR.$MINOR.$PATCH\033[0m"
        echo ""
        echo -e "\033[0;33m      Please upgrade your AWS CLI:\033[0m"
        echo -e "\033[0;36m        https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html\033[0m"
        exit 1
    fi
else
    echo -e "\033[0;33m      ⚠ Could not parse AWS CLI version, continuing anyway...\033[0m"
fi

# Step 3: Check AgentCore availability in current region
echo -e "\n\033[0;33m[3/11] Checking AgentCore availability in current region...\033[0m"
CURRENT_REGION=$(aws configure get region)
if [ -z "$CURRENT_REGION" ]; then
    echo -e "\033[0;31m      ❌ No AWS region configured\033[0m"
    echo ""
    echo -e "\033[0;33m      Please configure your AWS region using:\033[0m"
    echo -e "\033[0;36m        aws configure set region <your-region>\033[0m"
    echo ""
    echo -e "\033[0;90m      For supported regions, see:\033[0m"
    echo -e "\033[0;90m      https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock-regions.html\033[0m"
    exit 1
fi
echo -e "\033[0;90m      Target region: $CURRENT_REGION\033[0m"

# Try to list AgentCore runtimes to verify service availability
AGENTCORE_CHECK=$(aws bedrock-agentcore-control list-agent-runtimes --region "$CURRENT_REGION" --max-results 1 2>&1)
if [ $? -ne 0 ]; then
    echo -e "\033[0;31m      ❌ AgentCore is not available in region: $CURRENT_REGION\033[0m"
    echo ""
    echo -e "\033[0;90m      Error details:\033[0m"
    echo -e "\033[0;90m      $AGENTCORE_CHECK\033[0m"
    echo ""
    echo -e "\033[0;90m      For supported regions, see:\033[0m"
    echo -e "\033[0;90m      https://docs.aws.amazon.com/bedrock/latest/userguide/bedrock-regions.html\033[0m"
    exit 1
fi
echo -e "\033[0;32m      ✓ AgentCore is available in $CURRENT_REGION\033[0m"

# Step 4: Check Nova 2.5 Sonic availability (AgentCore sets AWS_REGION in the container itself)
echo -e "\n\033[0;33m[4/11] Checking Nova 2.5 Sonic availability...\033[0m"
# Must match BEDROCK_REGION and MODEL_ID in cdk/lib/runtime-stack.ts
BEDROCK_REGION="us-east-1"
MODEL_ID="amazon.nova-2-5-sonic"
if aws bedrock get-foundation-model --model-identifier "$MODEL_ID" --region "$BEDROCK_REGION" > /dev/null 2>&1; then
    echo -e "\033[0;32m      ✓ $MODEL_ID is available in $BEDROCK_REGION\033[0m"
else
    echo -e "\033[0;33m      ⚠ Could not find $MODEL_ID in $BEDROCK_REGION. Check model access in the Bedrock console.\033[0m"
fi
if ! command -v uv &> /dev/null; then
    echo -e "\033[0;31m❌ uv is required to package the agent (https://docs.astral.sh/uv/)\033[0m"
    echo -e "\033[0;36m   Install it with: curl -LsSf https://astral.sh/uv/install.sh | sh\033[0m"
    exit 1
fi
# Step 5: Install CDK dependencies (always, so upgrades in package.json are picked up)
echo -e "\n\033[0;33m[5/11] Installing CDK dependencies...\033[0m"
echo -e "\033[0;90m      (Installing AWS CDK libraries and TypeScript packages for infrastructure code)\033[0m"
cd cdk
npm install --no-fund --no-audit --loglevel=error
cd ..
# Step 6: Install frontend dependencies
echo -e "\n\033[0;33m[6/11] Installing frontend dependencies...\033[0m"
echo -e "\033[0;90m      (Installing React, Vite, Cognito SDK, and UI component libraries)\033[0m"
cd frontend
npm install
cd ..

# Step 7: Create placeholder dist
echo -e "\n\033[0;33m[7/11] Creating placeholder frontend build...\033[0m"
echo -e "\033[0;90m      (Generating temporary HTML file - required for CDK synthesis)\033[0m"
if [ ! -d "frontend/dist" ]; then
    mkdir -p frontend/dist
    echo '<!DOCTYPE html><html><body><h1>Building...</h1></body></html>' > frontend/dist/index.html
else
    echo -e "\033[0;90m      Placeholder already exists, skipping...\033[0m"
fi

# Step 8: Bootstrap CDK
echo -e "\n\033[0;33m[8/11] Bootstrapping CDK environment...\033[0m"
echo -e "\033[0;90m      (Setting up CDK deployment resources in your AWS account/region)\033[0m"
cd cdk
TIMESTAMP=$(date +%Y%m%d%H%M%S)
npx cdk bootstrap --output "cdk.out.$TIMESTAMP"
if [ $? -ne 0 ]; then
    echo -e "\033[0;31mCDK bootstrap failed\033[0m"
    exit 1
fi
cd ..

# Step 9: Deploy auth stack
echo -e "\n\033[0;33m[9/11] Deploying authentication stack...\033[0m"
echo -e "\033[0;90m      (Creating Cognito User Pool with email verification and password policies)\033[0m"
cd cdk
TIMESTAMP=$(date +%Y%m%d%H%M%S)
npx cdk deploy AgentCoreNovaSonicBidiAuth-$CURRENT_REGION --output "cdk.out.$TIMESTAMP" --require-approval never
if [ $? -ne 0 ]; then
    echo -e "\033[0;31mAuth deployment failed\033[0m"
    exit 1
fi
cd ..

# Upgrading from the container-based version: the code runtime gets a new name and ARN, so first
# drop the Frontend stack's old reference to the runtime ARN (CloudFormation can't change an export in use)
if aws cloudformation describe-stacks --stack-name "AgentCoreNovaSonicBidiInfra-$CURRENT_REGION" --region "$CURRENT_REGION" --no-cli-pager > /dev/null 2>&1; then
    echo -e "\033[0;90m      Upgrading from the container-based version: updating the frontend stack first...\033[0m"
    cd cdk
    TIMESTAMP=$(date +%Y%m%d%H%M%S)
    if ! npx cdk deploy AgentCoreNovaSonicBidiFrontend-$CURRENT_REGION --output "cdk.out.$TIMESTAMP" --require-approval never; then
        echo -e "\033[0;31mFrontend pre-upgrade deployment failed\033[0m"
        exit 1
    fi
    cd ..
fi

# Step 10: Deploy runtime stack (direct code deployment, no container build)
echo -e "\n\033[0;33m[10/11] Deploying AgentCore runtime stack...\033[0m"
echo -e "\033[0;90m      (Packaging the agent with uv as an arm64 Python 3.13 zip, uploading it, creating the AgentCore runtime)\033[0m"
echo -e "\033[0;90m      Note: Nova Sonic model calls use BEDROCK_REGION=us-east-1 by default.\033[0m"
echo -e "\033[0;90m      To change, update BEDROCK_REGION in cdk/lib/runtime-stack.ts before deploying.\033[0m"
cd cdk
TIMESTAMP=$(date +%Y%m%d%H%M%S)
CDK_OUTPUT=$(npx cdk deploy AgentCoreNovaSonicBidiRuntime-$CURRENT_REGION --output "cdk.out.$TIMESTAMP" --require-approval never 2>&1)
CDK_EXIT=$?
echo "$CDK_OUTPUT"
cd ..

if [ $CDK_EXIT -ne 0 ]; then
    if echo "$CDK_OUTPUT" | grep -q "Unrecognized resource types.*BedrockAgentCore"; then
        CURRENT_REGION=${AWS_DEFAULT_REGION:-${AWS_REGION:-unknown}}
        echo -e "\n\033[0;31m❌ DEPLOYMENT FAILED: AgentCore is not available in region '$CURRENT_REGION'\033[0m"
        echo ""
        echo -e "\033[0;33mPlease verify AgentCore availability in your target region:\033[0m"
        echo -e "\033[0;36mhttps://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-regions.html\033[0m"
        echo ""
        echo -e "\033[0;33mTo deploy to a supported region, set the AWS_DEFAULT_REGION environment variable:\033[0m"
        echo -e "\033[0;90m  export AWS_DEFAULT_REGION=\"your-supported-region\"\033[0m"
        echo -e "\033[0;90m  export AWS_REGION=\"your-supported-region\"\033[0m"
        echo -e "\033[0;90m  ./deploy-all.sh\033[0m"
        exit 1
    fi
    echo -e "\033[0;31mBackend deployment failed\033[0m"
    exit 1
fi

# Step 11: Remove the legacy container-build stack from earlier versions of this sample
echo -e "\n\033[0;33m[11/11] Checking for the legacy infrastructure stack...\033[0m"
LEGACY_STACK="AgentCoreNovaSonicBidiInfra-$CURRENT_REGION"
if aws cloudformation describe-stacks --stack-name "$LEGACY_STACK" --region "$CURRENT_REGION" --no-cli-pager > /dev/null 2>&1; then
    echo -e "\033[0;90m      Found $LEGACY_STACK (ECR repository, CodeBuild project, source bucket) from the container-based version.\033[0m"
    echo -e "\033[0;90m      The runtime now uses direct code deployment, so deleting it...\033[0m"
    aws cloudformation delete-stack --stack-name "$LEGACY_STACK" --region "$CURRENT_REGION" --no-cli-pager
    if aws cloudformation wait stack-delete-complete --stack-name "$LEGACY_STACK" --region "$CURRENT_REGION" --no-cli-pager; then
        echo -e "\033[0;32m      ✓ Deleted $LEGACY_STACK\033[0m"
    else
        echo -e "\033[0;33m      ⚠ Could not delete $LEGACY_STACK. Delete it from the CloudFormation console.\033[0m"
    fi
else
    echo -e "\033[0;32m      ✓ None found\033[0m"
fi

# Build and deploy frontend
echo -e "\nBuilding and deploying frontend..."
echo -e "\033[0;90m      (Retrieving AgentCore Runtime ID and Cognito config, building React app, deploying to S3 + CloudFront)\033[0m"
AGENT_RUNTIME_ARN=$(aws cloudformation describe-stacks --stack-name AgentCoreNovaSonicBidiRuntime-$CURRENT_REGION --region "$CURRENT_REGION" --query "Stacks[0].Outputs[?OutputKey=='AgentRuntimeArn'].OutputValue" --output text --no-cli-pager)
REGION=$(aws cloudformation describe-stacks --stack-name AgentCoreNovaSonicBidiRuntime-$CURRENT_REGION --region "$CURRENT_REGION" --query "Stacks[0].Outputs[?OutputKey=='Region'].OutputValue" --output text --no-cli-pager)
USER_POOL_ID=$(aws cloudformation describe-stacks --stack-name AgentCoreNovaSonicBidiAuth-$CURRENT_REGION --region "$CURRENT_REGION" --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text --no-cli-pager)
USER_POOL_CLIENT_ID=$(aws cloudformation describe-stacks --stack-name AgentCoreNovaSonicBidiAuth-$CURRENT_REGION --region "$CURRENT_REGION" --query "Stacks[0].Outputs[?OutputKey=='UserPoolClientId'].OutputValue" --output text --no-cli-pager)
IDENTITY_POOL_ID=$(aws cloudformation describe-stacks --stack-name AgentCoreNovaSonicBidiAuth-$CURRENT_REGION --region "$CURRENT_REGION" --query "Stacks[0].Outputs[?OutputKey=='IdentityPoolId'].OutputValue" --output text --no-cli-pager)

if [ -z "$AGENT_RUNTIME_ARN" ]; then
    echo -e "\033[0;31mFailed to get Agent Runtime ARN from stack outputs\033[0m"
    exit 1
fi

if [ -z "$REGION" ]; then
    echo -e "\033[0;31mFailed to get Region from stack outputs\033[0m"
    exit 1
fi

if [ -z "$USER_POOL_ID" ] || [ -z "$USER_POOL_CLIENT_ID" ] || [ -z "$IDENTITY_POOL_ID" ]; then
    echo -e "\033[0;31mFailed to get Cognito config from stack outputs\033[0m"
    exit 1
fi

echo -e "\033[0;32mAgent Runtime ARN: $AGENT_RUNTIME_ARN\033[0m"
echo -e "\033[0;32mRegion: $REGION\033[0m"
echo -e "\033[0;32mUser Pool ID: $USER_POOL_ID\033[0m"
echo -e "\033[0;32mUser Pool Client ID: $USER_POOL_CLIENT_ID\033[0m"
echo -e "\033[0;32mIdentity Pool ID: $IDENTITY_POOL_ID\033[0m"

# Build frontend
./scripts/build-frontend.sh "$USER_POOL_ID" "$USER_POOL_CLIENT_ID" "$IDENTITY_POOL_ID" "$AGENT_RUNTIME_ARN" "$REGION"
if [ $? -ne 0 ]; then
    echo -e "\033[0;31mFrontend build failed\033[0m"
    exit 1
fi

# Deploy frontend stack
cd cdk
TIMESTAMP=$(date +%Y%m%d%H%M%S)
npx cdk deploy AgentCoreNovaSonicBidiFrontend-$CURRENT_REGION --output "cdk.out.$TIMESTAMP" --require-approval never
if [ $? -ne 0 ]; then
    echo -e "\033[0;31mFrontend deployment failed\033[0m"
    exit 1
fi
cd ..

# Get CloudFront URL
WEBSITE_URL=$(aws cloudformation describe-stacks --stack-name AgentCoreNovaSonicBidiFrontend-$CURRENT_REGION --region "$CURRENT_REGION" --query "Stacks[0].Outputs[?OutputKey=='WebsiteUrl'].OutputValue" --output text --no-cli-pager)

echo -e "\n\033[0;32m=== Deployment Complete ===\033[0m"
echo -e "\033[0;36mWebsite URL: $WEBSITE_URL\033[0m"
echo -e "\033[0;36mAgent Runtime ARN: $AGENT_RUNTIME_ARN\033[0m"
echo -e "\033[0;36mRegion: $REGION\033[0m"
echo -e "\033[0;36mUser Pool ID: $USER_POOL_ID\033[0m"
echo -e "\033[0;36mUser Pool Client ID: $USER_POOL_CLIENT_ID\033[0m"
echo -e "\033[0;36mIdentity Pool ID: $IDENTITY_POOL_ID\033[0m"
echo -e "\n\033[0;33mNote: Users must sign up and log in to use the application\033[0m"
