import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import Avatar from '@cloudscape-design/chat-components/avatar';
import ChatBubble from '@cloudscape-design/chat-components/chat-bubble';
import LoadingBar from '@cloudscape-design/chat-components/loading-bar';
import SupportPromptGroup from '@cloudscape-design/chat-components/support-prompt-group';
import Alert from '@cloudscape-design/components/alert';
import AppLayout from '@cloudscape-design/components/app-layout';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import ButtonGroup from '@cloudscape-design/components/button-group';
import Container from '@cloudscape-design/components/container';
import ContentLayout from '@cloudscape-design/components/content-layout';
import Header from '@cloudscape-design/components/header';
import Icon from '@cloudscape-design/components/icon';
import LiveRegion from '@cloudscape-design/components/live-region';
import SpaceBetween from '@cloudscape-design/components/space-between';
import StatusIndicator from '@cloudscape-design/components/status-indicator';
import TopNavigation from '@cloudscape-design/components/top-navigation';
import * as tokens from '@cloudscape-design/design-tokens';
import { applyMode, Mode } from '@cloudscape-design/global-styles';
import { AuthUser, getCurrentUser, signOut } from './auth';
import { ConversationTurn, useVoiceAgent } from './hooks/useVoiceAgent';

const AuthModal = lazy(() => import('./AuthModal'));

const isLocalDev = import.meta.env.VITE_LOCAL_DEV === 'true';
const LOCAL_USER: AuthUser = { username: 'local-dev-user', email: 'local.developer@localhost' };

const SUPPORT_PROMPTS = [
  { id: 'calc', text: "What's 25 times 4?" },
  { id: 'weather', text: "What's the weather in Paris?" },
  { id: 'time', text: 'What time is it in Tokyo?' },
];

const ASSISTANT_NAME = 'Nova 2.5 Sonic assistant';

/** "jane.doe@example.com" -> "JD", "jane@example.com" -> "JA" */
function initialsFor(email: string): string {
  const words = email.split('@')[0].split(/[^a-zA-Z]+/).filter(Boolean);
  const initials = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? 'U').slice(0, 2);
  return initials.toUpperCase();
}

function preferredMode(): Mode {
  const stored = localStorage.getItem('visual-mode');
  if (stored === Mode.Dark || stored === Mode.Light) return stored;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? Mode.Dark : Mode.Light;
}

function TurnBubble({ turn, user }: { turn: ConversationTurn; user: AuthUser }) {
  const isUser = turn.role === 'user';
  const author = isUser ? user.email : ASSISTANT_NAME;
  const showActions = !isUser && turn.final && turn.text.length > 0;
  return (
    <ChatBubble
      type={isUser ? 'outgoing' : 'incoming'}
      align={isUser ? 'end' : 'start'}
      ariaLabel={`${author} at ${turn.timestamp.toLocaleTimeString()}`}
      avatar={
        isUser ? (
          <Avatar ariaLabel={author} tooltipText={author} initials={initialsFor(user.email)} />
        ) : (
          <Avatar ariaLabel={author} tooltipText={author} iconName="gen-ai" color="gen-ai" />
        )
      }
      actions={
        showActions ? (
          <ButtonGroup
            variant="icon"
            ariaLabel="Response actions"
            items={[
              {
                type: 'icon-copy-to-clipboard',
                id: 'copy',
                text: 'Copy',
                textToCopy: turn.text,
                copySuccessText: 'Response copied',
                copyErrorText: 'Response could not be copied',
              },
            ]}
          />
        ) : undefined
      }
    >
      {turn.text}
      {turn.interrupted && (
        <Box variant="small" color="text-status-inactive">
          Interrupted
        </Box>
      )}
    </ChatBubble>
  );
}

export default function App() {
  const voiceAgent = useVoiceAgent();
  const chatLogRef = useRef<HTMLDivElement>(null);

  const [user, setUser] = useState<AuthUser | null>(isLocalDev ? LOCAL_USER : null);
  const [checkingAuth, setCheckingAuth] = useState(!isLocalDev);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [mode, setMode] = useState<Mode>(preferredMode);

  useEffect(() => {
    applyMode(mode);
    localStorage.setItem('visual-mode', mode);
  }, [mode]);

  useEffect(() => {
    if (isLocalDev) return;
    getCurrentUser()
      .then(setUser)
      .catch(() => setUser(null))
      .finally(() => setCheckingAuth(false));
  }, []);

  // Keep the newest message in view; only the message log scrolls.
  useEffect(() => {
    const log = chatLogRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [voiceAgent.turns, voiceAgent.isGenerating]);

  const handleSignOut = () => {
    voiceAgent.stop();
    signOut();
    setUser(null);
  };

  const { status, turns, isGenerating, isSpeaking, activity, awaitingTranscript: waitingForAssistant } = voiceAgent;

  let statusText = 'Listening';
  if (activity) statusText = activity;
  else if (isSpeaking) statusText = 'Speaking';
  else if (isGenerating) statusText = 'Generating a response';

  const accountUtility = isLocalDev
    ? { type: 'button' as const, text: 'Local development', iconName: 'settings' as const }
    : {
        type: 'button' as const,
        text: user ? `Sign out ${user.email}` : 'Sign in',
        iconName: user ? ('user-profile' as const) : ('lock-private' as const),
        onClick: () => (user ? handleSignOut() : setShowAuthModal(true)),
      };

  return (
    <>
      <div id="top-nav">
        <TopNavigation
          identity={{ href: '#', title: 'Nova 2.5 Sonic voice agent' }}
          utilities={[
            {
              type: 'button',
              text: mode === Mode.Dark ? 'Light mode' : 'Dark mode',
              onClick: () => setMode(mode === Mode.Dark ? Mode.Light : Mode.Dark),
            },
            accountUtility,
          ]}
        />
      </div>
      {showAuthModal && (
        <Suspense fallback={null}>
          <AuthModal
            visible={showAuthModal}
            onDismiss={() => setShowAuthModal(false)}
            onSuccess={async () => {
              setShowAuthModal(false);
              setUser(await getCurrentUser());
            }}
          />
        </Suspense>
      )}
      <AppLayout
        headerSelector="#top-nav"
        navigationHide
        toolsHide
        maxContentWidth={880}
        content={
          <ContentLayout
            header={
              <Header
                variant="h1"
                description="Talk with an assistant powered by Amazon Nova 2.5 Sonic on Amazon Bedrock AgentCore. It can calculate, check the weather, and tell the time."
              >
                Voice assistant
              </Header>
            }
          >
            <SpaceBetween size="l">
              {voiceAgent.error && (
                <Alert type="error" dismissible onDismiss={voiceAgent.clearError}>
                  {voiceAgent.error}
                </Alert>
              )}
              {voiceAgent.notice && (
                <Alert type="info" dismissible onDismiss={voiceAgent.clearNotice}>
                  {voiceAgent.notice}
                </Alert>
              )}
              {checkingAuth ? (
                <StatusIndicator type="loading">Checking your session</StatusIndicator>
              ) : !user ? (
                <Alert
                  type="info"
                  action={<Button onClick={() => setShowAuthModal(true)}>Sign in</Button>}
                >
                  Sign in or create an account to start a voice conversation.
                </Alert>
              ) : (
                <Container
                  header={
                    <Header variant="h2">Conversation</Header>
                  }
                  footer={
                    status === 'active' ? (
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: tokens.spaceScaledS,
                          padding: `${tokens.spaceScaledXs} ${tokens.spaceScaledS}`,
                          border: `${tokens.borderWidthField} solid ${tokens.colorBorderInputFocused}`,
                          borderRadius: tokens.borderRadiusInput,
                          color: tokens.colorTextAccent,
                        }}
                      >
                        <Icon name="microphone" />
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <LiveRegion>
                            <Box color="text-body-secondary">{statusText}</Box>
                          </LiveRegion>
                          {(isGenerating || isSpeaking) && <LoadingBar variant="gen-ai" />}
                        </div>
                        <Button variant="icon" iconName="stop-circle" ariaLabel="End conversation" onClick={voiceAgent.stop} />
                      </div>
                    ) : (
                      <Button
                        variant="primary"
                        iconName="microphone"
                        fullWidth
                        loading={status === 'connecting'}
                        onClick={voiceAgent.start}
                      >
                        {status === 'connecting' ? 'Connecting' : 'Start conversation'}
                      </Button>
                    )
                  }
                >
                  <div
                    ref={chatLogRef}
                    role="log"
                    aria-label="Conversation messages"
                    style={{ height: 'min(55vh, 520px)', overflowY: 'auto', paddingInlineEnd: tokens.spaceScaledXs }}
                  >
                    {turns.length === 0 && !waitingForAssistant ? (
                      <Box textAlign="center" color="text-body-secondary" padding="xxl">
                        {status === 'active'
                          ? 'Say hello, or choose a suggestion.'
                          : 'Choose Start conversation and allow microphone access. You can interrupt the assistant at any time.'}
                      </Box>
                    ) : (
                      <SpaceBetween size="s">
                        {turns.map((turn) => (
                          <TurnBubble key={turn.id} turn={turn} user={user} />
                        ))}
                        {waitingForAssistant && (
                          <ChatBubble
                            type="incoming"
                            ariaLabel={`${ASSISTANT_NAME} is generating a response`}
                            showLoadingBar
                            avatar={
                              <Avatar
                                ariaLabel={ASSISTANT_NAME}
                                tooltipText={ASSISTANT_NAME}
                                iconName="gen-ai"
                                color="gen-ai"
                                loading
                              />
                            }
                          >
                            <Box color="text-status-inactive">{activity ?? 'Generating a response'}</Box>
                          </ChatBubble>
                        )}
                      </SpaceBetween>
                    )}
                  </div>
                  {status === 'active' && !isGenerating && (
                    <Box padding={{ top: 's' }}>
                      <SupportPromptGroup
                        ariaLabel="Suggested questions"
                        alignment="horizontal"
                        items={SUPPORT_PROMPTS}
                        onItemClick={({ detail }) => {
                          const prompt = SUPPORT_PROMPTS.find((item) => item.id === detail.id);
                          if (prompt) voiceAgent.sendText(prompt.text);
                        }}
                      />
                    </Box>
                  )}
                </Container>
              )}
            </SpaceBetween>
          </ContentLayout>
        }
      />
    </>
  );
}
