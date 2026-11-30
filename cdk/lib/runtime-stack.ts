import { execFileSync } from 'child_process';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as bedrockagentcore from 'aws-cdk-lib/aws-bedrockagentcore';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as s3assets from 'aws-cdk-lib/aws-s3-assets';
import { Construct } from 'constructs';

export interface AgentCoreStackProps extends cdk.StackProps {
  userPool: cognito.IUserPool;
  userPoolClient: cognito.IUserPoolClient;
}

/**
 * AgentCore Runtime name. The runtime ID and ARN are "<name>-<suffix>"; the Auth stack scopes
 * user permissions to it. AgentCore can't switch an existing runtime between container and code
 * artifacts, so this name differs from the earlier container-based version (nova_sonic_bidi_agent).
 */
export const RUNTIME_NAME = 'nova_sonic_voice_agent';
const AGENT_DIR = path.join(__dirname, '..', '..', 'agent');
const PACKAGE_SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'package_agent.py');

/**
 * Voice agent on AgentCore Runtime with direct code deployment: the agent and its arm64
 * Linux dependencies are uploaded as a zip and run on the managed Python 3.13 runtime.
 * No container image, ECR repository, or build pipeline is needed.
 */
export class AgentCoreStack extends cdk.Stack {
  public readonly agentRuntimeArn: string;

  constructor(scope: Construct, id: string, props: AgentCoreStackProps) {
    super(scope, id, props);

    const region = this.region;
    const account = this.account;

    // Deployment package, built locally by scripts/package_agent.py (uv, no Docker) during synth.
    // The asset hash comes from the agent sources, so the zip is rebuilt and the runtime updated
    // only when strands_agent.py or requirements.txt change.
    const agentCode = new s3assets.Asset(this, 'AgentCode', {
      path: AGENT_DIR,
      assetHashType: cdk.AssetHashType.SOURCE,
      exclude: ['venv', 'dist', 'tests', '__pycache__', '*.pyc', 'requirements.in'],
      bundling: {
        // Required by the API but never used: local bundling always succeeds or fails loudly.
        image: cdk.DockerImage.fromRegistry('local-bundling-only'),
        outputType: cdk.BundlingOutput.ARCHIVED,
        local: {
          tryBundle(outputDir: string): boolean {
            try {
              execFileSync('uv', ['run', '--no-project', 'python', PACKAGE_SCRIPT, path.join(outputDir, 'deployment_package.zip')], {
                stdio: 'inherit',
              });
            } catch (error) {
              throw new Error(`Packaging the agent failed. Install uv (https://docs.astral.sh/uv/) and retry. ${error}`);
            }
            return true;
          },
        },
      },
    });

    // Execution role assumed by AgentCore Runtime for this agent
    const agentRole = new iam.Role(this, 'AgentRuntimeRole', {
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: { StringEquals: { 'aws:SourceAccount': account } },
      }),
      description: 'Execution role for the Nova Sonic Bidi AgentCore runtime',
    });

    // Read this deployment package only. (Asset.grantRead would allow the whole CDK assets
    // bucket, which holds every CDK asset in the account.)
    agentRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadAgentCodePackage',
      actions: ['s3:GetObject'],
      resources: [agentCode.bucket.arnForObjects(agentCode.s3ObjectKey)],
    }));

    // CloudWatch Logs
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:DescribeLogStreams', 'logs:CreateLogGroup'],
      resources: [`arn:aws:logs:${region}:${account}:log-group:/aws/bedrock-agentcore/runtimes/*`],
    }));
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:DescribeLogGroups'],
      resources: [`arn:aws:logs:${region}:${account}:log-group:*`],
    }));
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [`arn:aws:logs:${region}:${account}:log-group:/aws/bedrock-agentcore/runtimes/*:log-stream:*`],
    }));

    // X-Ray tracing and CloudWatch metrics
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['xray:PutTraceSegments', 'xray:PutTelemetryRecords', 'xray:GetSamplingRules', 'xray:GetSamplingTargets'],
      resources: ['*'],
    }));
    agentRole.addToPolicy(new iam.PolicyStatement({
      actions: ['cloudwatch:PutMetricData'],
      resources: ['*'],
      conditions: { StringEquals: { 'cloudwatch:namespace': 'bedrock-agentcore' } },
    }));

    // AgentCore Identity workload access tokens
    agentRole.addToPolicy(new iam.PolicyStatement({
      sid: 'GetAgentAccessToken',
      actions: [
        'bedrock-agentcore:GetWorkloadAccessToken',
        'bedrock-agentcore:GetWorkloadAccessTokenForJWT',
        'bedrock-agentcore:GetWorkloadAccessTokenForUserId',
      ],
      resources: [
        `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default`,
        `arn:aws:bedrock-agentcore:${region}:${account}:workload-identity-directory/default/workload-identity/${RUNTIME_NAME}-*`,
      ],
    }));

    // Nova Sonic invocation. InvokeModelWithBidirectionalStream is authorized by
    // bedrock:InvokeModel. Scoped to Amazon Nova Sonic models in any region, because
    // BEDROCK_REGION can differ from the deployment region.
    agentRole.addToPolicy(new iam.PolicyStatement({
      sid: 'NovaSonicInvocation',
      actions: ['bedrock:InvokeModel'],
      resources: ['arn:aws:bedrock:*::foundation-model/amazon.nova-*sonic*'],
    }));

    const agentRuntime = new bedrockagentcore.CfnRuntime(this, 'AgentRuntime', {
      agentRuntimeName: RUNTIME_NAME,
      description: 'Nova 2.5 Sonic voice agent with WebSocket streaming and SigV4 (Cognito Identity Pool) auth',
      roleArn: agentRole.roleArn,
      agentRuntimeArtifact: {
        codeConfiguration: {
          code: {
            s3: {
              bucket: agentCode.s3BucketName,
              prefix: agentCode.s3ObjectKey,
            },
          },
          runtime: 'PYTHON_3_13',
          entryPoint: ['strands_agent.py'],
        },
      },
      networkConfiguration: { networkMode: 'PUBLIC' },
      // HTTP protocol serves /ping and the /ws WebSocket on port 8080
      protocolConfiguration: 'HTTP',
      // Default IAM (SigV4) inbound auth: browsers sign the WebSocket URL with temporary
      // credentials from the Cognito Identity Pool.
      environmentVariables: {
        // Listen on all interfaces inside the session's microVM so AgentCore can reach port 8080
        AGENT_HOST: '0.0.0.0',
        MODEL_ID: 'amazon.nova-2-5-sonic',
        VOICE: 'tiffany',
        // Mono 16-bit PCM. The browser sends 16 kHz and plays 24 kHz.
        INPUT_SAMPLE_RATE: '16000',
        OUTPUT_SAMPLE_RATE: '24000',
        LOG_LEVEL: 'INFO',
        // BEDROCK_REGION: region where Nova Sonic model calls are made.
        // Nova 2.5 Sonic is available in select regions (for example us-east-1, us-west-2,
        // eu-north-1, ap-northeast-1). See:
        // https://docs.aws.amazon.com/bedrock/latest/userguide/models-regions.html
        BEDROCK_REGION: 'us-east-1',
      },
      tags: {
        Environment: 'dev',
        Application: 'nova-sonic-bidi-agent',
      },
    });
    // The role's policy (including S3 read of the package) must exist before the runtime starts
    agentRuntime.node.addDependency(agentRole);

    this.agentRuntimeArn = agentRuntime.attrAgentRuntimeArn;

    new cdk.CfnOutput(this, 'AgentRuntimeArn', {
      value: agentRuntime.attrAgentRuntimeArn,
      description: 'Nova Sonic Bidi AgentCore Runtime ARN',
      exportName: `AgentCoreNovaSonicBidiRuntimeArn-${region}`,
    });
    new cdk.CfnOutput(this, 'RoleArn', {
      value: agentRole.roleArn,
      description: 'IAM role ARN used by the AgentCore Runtime',
    });
    new cdk.CfnOutput(this, 'EndpointName', {
      value: 'DEFAULT',
      description: 'Runtime Endpoint Name (DEFAULT auto-created)',
      exportName: `AgentCoreNovaSonicBidiEndpointName-${region}`,
    });
    new cdk.CfnOutput(this, 'Region', {
      value: region,
      description: 'AWS Region for AgentCore Runtime',
      exportName: `AgentCoreNovaSonicBidiRegion-${region}`,
    });
  }
}
