#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { execSync } from 'child_process';
import { AgentCoreStack } from '../lib/runtime-stack';
import { FrontendStack } from '../lib/frontend-stack';
import { AuthStack } from '../lib/auth-stack';

// Inline region detection: AWS_DEFAULT_REGION > AWS_REGION > aws configure get region > us-east-1
function getRegion(): string {
  const region = process.env.AWS_DEFAULT_REGION || process.env.AWS_REGION;
  if (region) return region;
  try {
    const r = execSync('aws configure get region', { encoding: 'utf-8' }).trim();
    if (r) return r;
  } catch { /* ignore */ }
  return 'us-east-1';
}

const region = getRegion();
const app = new cdk.App();

// Auth stack (Cognito User Pool)
const authStack = new AuthStack(app, `AgentCoreNovaSonicBidiAuth-${region}`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: region,
  },
  description: 'Nova Sonic Bidi Authentication: Cognito User Pool for API access',
});

// Runtime stack: agent code package, execution role and AgentCore Runtime
new AgentCoreStack(app, `AgentCoreNovaSonicBidiRuntime-${region}`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: region,
  },
  userPool: authStack.userPool,
  userPoolClient: authStack.userPoolClient,
  description: 'Nova Sonic Bidi Runtime: Voice agent with bidirectional streaming',
});

// Frontend stack (depends on the auth stack; the runtime ARN is injected at build time by scripts/build-frontend)
new FrontendStack(app, `AgentCoreNovaSonicBidiFrontend-${region}`, {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: region,
  },
  userPoolId: authStack.userPool.userPoolId,
  userPoolClientId: authStack.userPoolClient.userPoolClientId,
  identityPoolId: authStack.identityPool.ref,
  region: region,
  description: 'Nova Sonic Bidi Frontend: Voice interface with WebSocket streaming',
});

app.synth();
