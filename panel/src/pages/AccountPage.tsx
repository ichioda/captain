import { useState, type FormEvent } from 'react';
import { Button, Input, LayerCard } from '@cloudflare/kumo';
import { api, useAction, type Account } from '../api';
import { Page } from '../Page';
import { TwoFactor } from './TwoFactor';

export function AccountPage({ account, onAccount }: { account: Account; onAccount: (account: Account) => void }) {
  const [username, setUsername] = useState(account.username ?? '');
  const [password, setPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const { run, busy } = useAction();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run(async () => {
      onAccount(await api<Account>('/credentials', 'PUT', { username, password, currentPassword }));
      setPassword('');
      setCurrentPassword('');
    }, 'Sign-in changed');
  };

  return (
    <Page title="Account" about="The username and password for this panel. Changing them signs out every other browser.">
      <form onSubmit={submit} className="grid gap-6">
        <LayerCard className="grid gap-6 bg-kumo-base px-5 py-5">
          <Input label="Username" autoComplete="username" required maxLength={64} value={username} onChange={(e) => setUsername(e.target.value)} />
          <Input type="password" label="New password" autoComplete="new-password" description="At least 10 characters." required minLength={10} maxLength={200} value={password} onChange={(e) => setPassword(e.target.value)} />
          <Input type="password" label="Current password" autoComplete="current-password" required value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} />
        </LayerCard>
        <Button type="submit" variant="primary" className="w-fit" loading={busy}>Change sign-in</Button>
      </form>
      <TwoFactor account={account} onAccount={onAccount} />
    </Page>
  );
}
