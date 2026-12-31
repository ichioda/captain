import { useState } from 'react';
import { Badge, Banner, Button, Input, LayerCard, LayerDialog, Text } from '@cloudflare/kumo';
import { encode } from 'uqr';
import { api, type Account } from '../api';
import { CodeInput } from '../CodeInput';

type Step = 'password' | 'scan' | 'off';

const STEPS: Record<Step, { title: string; about: string; action: string }> = {
  password: { title: 'Set up two-factor sign-in', about: 'Enter your password to start. You need an authenticator app on your phone.', action: 'Continue' },
  scan: { title: 'Scan the QR code', about: 'Then enter the code the app shows. This signs out every other browser.', action: 'Turn on' },
  off: { title: 'Turn off two-factor sign-in', about: 'Signing in will need only your password. To move to a new phone, turn it off and set it up again there.', action: 'Turn off' }
};

/** Dark modules on white in both themes, as some apps cannot read an inverted code. */
function QrCode({ text }: { text: string }) {
  const { data, size } = encode(text, { border: 2 });
  const path = data.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : ''))).join('');
  return (
    <svg viewBox={`0 0 ${size} ${size}`} className="size-48 rounded-md bg-white" shapeRendering="crispEdges" role="img" aria-label="QR code for your authenticator app">
      <path d={path} fill="#000" />
    </svg>
  );
}

export function TwoFactor({ account, onAccount }: { account: Account; onAccount: (account: Account) => void }) {
  const [open, setOpen] = useState(false);
  // Kept while the dialog closes, so that its text does not change on the way out.
  const [step, setStep] = useState<Step>('password');
  const [setup, setSetup] = useState({ secret: '', uri: '' });
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const on = account.twoFactor;
  const { title, about, action } = STEPS[step];
  const ready = (step === 'scan' || password !== '') && (step === 'password' || /^\d{6}$/.test(code.replace(/\s/g, '')));

  const start = () => {
    setStep(on ? 'off' : 'password');
    setPassword('');
    setCode('');
    setError('');
    setOpen(true);
  };
  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    try {
      if (step === 'password') {
        setSetup(await api('/two-factor', 'POST', { currentPassword: password }));
        setStep('scan');
      } else {
        onAccount(step === 'off'
          ? await api<Account>('/two-factor', 'DELETE', { currentPassword: password, code })
          : await api<Account>('/two-factor', 'PUT', { code }));
        setOpen(false);
      }
    } catch (err) {
      setError((err as Error).message);
      setCode('');
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <LayerCard className="flex flex-wrap items-center gap-x-5 gap-y-3 bg-kumo-base px-5 py-4">
        <div className="grid min-w-48 flex-1 gap-0.5">
          <h2 className="flex items-center gap-2.5 text-lg font-semibold">
            Two-factor sign-in
            {on ? <Badge variant="success">On</Badge> : <Badge variant="secondary">Off</Badge>}
          </h2>
          <p className="text-kumo-subtle">
            {on ? 'Signing in needs your password and a code from your authenticator app.' : 'Ask for a code from an authenticator app after the password.'}
          </p>
        </div>
        <Button aria-label={`${on ? 'Turn off' : 'Set up'} two-factor sign-in`} onClick={start}>{on ? 'Turn off' : 'Set up'}</Button>
      </LayerCard>

      <LayerDialog.Root open={open} onOpenChange={setOpen}>
        <LayerDialog.Content>
          <LayerDialog.Title>{title}</LayerDialog.Title>
          <LayerDialog.Description>{about}</LayerDialog.Description>
          <LayerDialog.Body>
            <form className="grid gap-5" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
              {error && <Banner variant="error" title={error} />}
              {step === 'scan' ? (
                <div className="flex flex-wrap items-center gap-5">
                  <QrCode text={setup.uri} />
                  <div className="grid min-w-0 flex-1 basis-44 gap-2">
                    <Text>Cannot scan it? Enter this key in the app:</Text>
                    <code className="font-mono text-sm break-words select-all">{setup.secret.replace(/.{4}(?=.)/g, '$& ')}</code>
                  </div>
                </div>
              ) : (
                <Input type="password" label="Current password" autoComplete="current-password" autoFocus required value={password} onChange={(e) => setPassword(e.target.value)} />
              )}
              {step !== 'password' && <CodeInput value={code} onChange={setCode} autoFocus={step === 'scan'} />}
              {/* Two fields and no submit button would turn Enter off. */}
              <button type="submit" hidden />
            </form>
          </LayerDialog.Body>
          <LayerDialog.Actions dismissLabel="Cancel">
            <LayerDialog.Action variant={step === 'off' ? 'destructive' : undefined} onClick={() => void submit()} loading={busy} disabled={!ready}>{action}</LayerDialog.Action>
          </LayerDialog.Actions>
        </LayerDialog.Content>
      </LayerDialog.Root>
    </>
  );
}
