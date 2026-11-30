import { useState } from 'react';
import Alert from '@cloudscape-design/components/alert';
import Box from '@cloudscape-design/components/box';
import Button from '@cloudscape-design/components/button';
import Form from '@cloudscape-design/components/form';
import FormField from '@cloudscape-design/components/form-field';
import Input from '@cloudscape-design/components/input';
import Modal from '@cloudscape-design/components/modal';
import SpaceBetween from '@cloudscape-design/components/space-between';
import { confirmSignUp, signIn, signUp } from './auth';

interface AuthModalProps {
  visible: boolean;
  onDismiss: () => void;
  onSuccess: () => void;
}

type AuthMode = 'signin' | 'signup' | 'confirm' | 'new-password';

const TITLES: Record<AuthMode, string> = {
  signin: 'Sign in',
  signup: 'Create account',
  confirm: 'Verify your email',
  'new-password': 'Choose a new password',
};

const ACTIONS: Record<AuthMode, string> = {
  signin: 'Sign in',
  signup: 'Create account',
  confirm: 'Verify',
  'new-password': 'Set password',
};

const PASSWORD_RULES = 'At least 8 characters, with uppercase and lowercase letters and a number.';

const errorMessage = (err: unknown, fallback: string) => (err instanceof Error && err.message) || fallback;

export default function AuthModal({ visible, onDismiss, onSuccess }: AuthModalProps) {
  const [mode, setMode] = useState<AuthMode>('signin');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmCode, setConfirmCode] = useState('');
  const [completeNewPassword, setCompleteNewPassword] = useState<((pw: string) => Promise<void>) | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const resetForm = () => {
    setEmail('');
    setPassword('');
    setNewPassword('');
    setConfirmCode('');
    setCompleteNewPassword(null);
    setMode('signin');
    setError('');
  };

  const finish = () => {
    resetForm();
    onSuccess();
  };

  const run = async (action: () => Promise<void>, fallback: string) => {
    setLoading(true);
    setError('');
    try {
      await action();
    } catch (err) {
      setError(errorMessage(err, fallback));
    } finally {
      setLoading(false);
    }
  };

  const handleSignIn = () =>
    run(async () => {
      const result = await signIn(email, password);
      if (result.status === 'new-password-required') {
        setCompleteNewPassword(() => result.completeNewPassword);
        setMode('new-password');
        return;
      }
      finish();
    }, 'Sign in failed.');

  const handleSignUp = () =>
    run(async () => {
      await signUp(email, password);
      setMode('confirm');
    }, 'Account creation failed.');

  const handleConfirm = () =>
    run(async () => {
      await confirmSignUp(email, confirmCode);
      await signIn(email, password);
      finish();
    }, 'Verification failed.');

  const handleNewPassword = () =>
    run(async () => {
      if (!completeNewPassword) throw new Error('Sign in again to set a new password.');
      await completeNewPassword(newPassword);
      finish();
    }, 'The new password was not accepted.');

  const submit = { signin: handleSignIn, signup: handleSignUp, confirm: handleConfirm, 'new-password': handleNewPassword }[mode];

  const handleDismiss = () => {
    resetForm();
    onDismiss();
  };

  return (
    <Modal
      visible={visible}
      onDismiss={handleDismiss}
      header={TITLES[mode]}
      footer={
        <Box float="right">
          <SpaceBetween direction="horizontal" size="xs">
            <Button variant="link" onClick={handleDismiss}>
              Cancel
            </Button>
            <Button variant="primary" onClick={submit} loading={loading}>
              {ACTIONS[mode]}
            </Button>
          </SpaceBetween>
        </Box>
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <Form>
          <SpaceBetween size="m">
            {error && (
              <Alert type="error" dismissible onDismiss={() => setError('')}>
                {error}
              </Alert>
            )}
            {mode === 'confirm' && (
              <>
                <Alert type="info">We sent a verification code to {email}.</Alert>
                <FormField label="Verification code">
                  <Input value={confirmCode} onChange={({ detail }) => setConfirmCode(detail.value)} inputMode="numeric" />
                </FormField>
              </>
            )}
            {mode === 'new-password' && (
              <>
                <Alert type="info">Your account uses a temporary password. Choose a new password to finish signing in.</Alert>
                <FormField label="New password" description={PASSWORD_RULES}>
                  <Input
                    value={newPassword}
                    onChange={({ detail }) => setNewPassword(detail.value)}
                    type="password"
                    autoComplete="new-password"
                  />
                </FormField>
              </>
            )}
            {(mode === 'signin' || mode === 'signup') && (
              <>
                <FormField label="Email">
                  <Input value={email} onChange={({ detail }) => setEmail(detail.value)} type="email" autoComplete="username" />
                </FormField>
                <FormField label="Password" description={mode === 'signup' ? PASSWORD_RULES : undefined}>
                  <Input
                    value={password}
                    onChange={({ detail }) => setPassword(detail.value)}
                    type="password"
                    autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                  />
                </FormField>
                <Box textAlign="center">
                  {mode === 'signin' ? "Don't have an account? " : 'Already have an account? '}
                  <Button variant="inline-link" onClick={() => setMode(mode === 'signin' ? 'signup' : 'signin')}>
                    {mode === 'signin' ? 'Create one' : 'Sign in'}
                  </Button>
                </Box>
              </>
            )}
          </SpaceBetween>
        </Form>
      </form>
    </Modal>
  );
}
