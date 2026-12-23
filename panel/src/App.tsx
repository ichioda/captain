import { useEffect, useState, useSyncExternalStore } from 'react';
import { Banner, Button, Loader, Sidebar, Text } from '@cloudflare/kumo';
import {
  BrainIcon, ChartBarIcon, GlobeHemisphereWestIcon, KeyIcon, ListMagnifyingGlassIcon, MoonIcon, PuzzlePieceIcon, SignOutIcon, SunIcon, UserIcon, WarningIcon
} from '@phosphor-icons/react';
import { api, session, type Account } from './api';
import logo from './assets/logo.png';
import { Login } from './Login';
import { AccountPage } from './pages/AccountPage';
import { Challenges } from './pages/Challenges';
import { Keys } from './pages/Keys';
import { Logs } from './pages/Logs';
import { Models } from './pages/Models';
import { Overview } from './pages/Overview';
import { Proxy } from './pages/Proxy';
import { toggleTheme, useDark } from './theme';

const PAGES = [
  { id: '', name: 'Overview', icon: ChartBarIcon },
  { id: 'logs', name: 'Logs', icon: ListMagnifyingGlassIcon },
  { id: 'challenges', name: 'Challenges', icon: PuzzlePieceIcon },
  { id: 'models', name: 'Models', icon: BrainIcon },
  { id: 'proxy', name: 'Proxy', icon: GlobeHemisphereWestIcon },
  { id: 'keys', name: 'API keys', icon: KeyIcon },
  { id: 'account', name: 'Account', icon: UserIcon }
];

const useHash = () =>
  useSyncExternalStore(
    (notify) => (addEventListener('hashchange', notify), () => removeEventListener('hashchange', notify)),
    () => location.hash.replace(/^#\/?/, '')
  );

export function App() {
  const [account, setAccount] = useState<Account | null>(null);
  const [failed, setFailed] = useState('');

  useEffect(() => {
    session.ended = () => setAccount({ username: null });
    api<Account>('/session').then(setAccount, (err: Error) => setFailed(err.message));
  }, []);

  if (failed) {
    return (
      <main className="grid min-h-dvh place-content-center justify-items-center gap-4 p-6">
        <Text>{failed}</Text>
        <Button onClick={() => location.reload()}>Try again</Button>
      </main>
    );
  }
  if (!account) return <main className="grid min-h-dvh place-content-center"><Loader /></main>;
  if (!account.username) return <Login onSignedIn={setAccount} />;
  return <Shell account={account} onAccount={setAccount} />;
}

function Shell({ account, onAccount }: { account: Account; onAccount: (account: Account) => void }) {
  const hash = useHash();
  const page = PAGES.find((candidate) => candidate.id === hash) ?? PAGES[0];
  const dark = useDark();
  useEffect(() => { document.title = page.name + ' – Captain'; scrollTo(0, 0); }, [page]);

  const signOut = () => api('/logout', 'POST').catch(() => {}).then(() => onAccount({ username: null }));

  return (
    <Sidebar.Provider defaultOpen collapsible="icon" className="min-h-dvh">
      <Sidebar className="md:sticky md:top-0 md:h-dvh">
        <Sidebar.Header>
          <a href="#/" className="flex items-center gap-2 overflow-hidden px-1 py-1 font-display text-xl font-semibold whitespace-nowrap">
            <img src={logo} alt="" className="size-8 shrink-0" />
            <span>Captain</span>
          </a>
        </Sidebar.Header>
        <Sidebar.Content>
          <Sidebar.Group>
            <Sidebar.Menu>
              {PAGES.map(({ id, name, icon }) => (
                <Sidebar.MenuButton key={id} icon={icon} href={'#/' + id} active={page.id === id} tooltip={name}>{name}</Sidebar.MenuButton>
              ))}
            </Sidebar.Menu>
          </Sidebar.Group>
        </Sidebar.Content>
        <Sidebar.Footer className="h-auto py-2">
          <Sidebar.Menu>
            <Sidebar.MenuButton icon={dark ? SunIcon : MoonIcon} onClick={toggleTheme} tooltip={dark ? 'Light mode' : 'Dark mode'}>
              {dark ? 'Light mode' : 'Dark mode'}
            </Sidebar.MenuButton>
            <Sidebar.MenuButton icon={SignOutIcon} onClick={signOut} tooltip="Sign out">Sign out</Sidebar.MenuButton>
          </Sidebar.Menu>
        </Sidebar.Footer>
      </Sidebar>
      <main className="min-w-0 flex-1">
        <div className="flex items-center gap-3 border-b border-kumo-line bg-kumo-base px-4 py-2 md:hidden">
          <Sidebar.Trigger />
          <span className="font-medium">{page.name}</span>
        </div>
        {account.generated && page.id !== 'account' && (
          <Banner
            variant="alert"
            className="rounded-none"
            icon={<WarningIcon weight="fill" />}
            title="You are still using the generated password"
            description="Choose your own on the account page."
            action={<Button size="sm" onClick={() => { location.hash = '#/account'; }}>Change password</Button>}
          />
        )}
        {page.id === '' && <Overview />}
        {page.id === 'logs' && <Logs />}
        {page.id === 'challenges' && <Challenges />}
        {page.id === 'models' && <Models />}
        {page.id === 'proxy' && <Proxy />}
        {page.id === 'keys' && <Keys />}
        {page.id === 'account' && <AccountPage account={account} onAccount={onAccount} />}
      </main>
    </Sidebar.Provider>
  );
}
