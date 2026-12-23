import { useState, type FormEvent } from 'react';
import { Banner, Button, Input, LayerCard, Link } from '@cloudflare/kumo';
import { api, useAction, useApi, type ModelsInfo, type ProviderInfo } from '../api';
import { ModelPicker, PROVIDER_NAMES, useModelLists, type ModelList } from '../ModelPicker';
import { Page, Waiting } from '../Page';

const ABOUT = {
  openrouter: { text: 'Models from many vendors with one key.', keys: 'https://openrouter.ai/settings/keys' },
  liquid: { text: 'The d1 models, straight from Liquid.', keys: 'https://console.liquid.ai/dashboard/api-keys' },
  custom: { text: 'Any server that speaks the Decisions API, such as open weights on this machine.', keys: '' }
};

export function Models() {
  const { data, error, reload } = useApi<ModelsInfo>('/models');
  const lists = useModelLists(data);
  const refresh = useAction();
  const choose = useAction();
  const usable = data?.providers.find((provider) => provider.id === data.default.provider)?.ready;
  return (
    <Page title="Models" about="The decision model looks at the captcha and answers questions about it. Add a provider's key and its models load here.">
      {!data ? <Waiting error={error} /> : (
        <>
          {!usable && (
            <Banner variant="alert" title={`${data.default.model} cannot be called yet`} description={`Add the ${data.default.provider === 'custom' ? 'address of your server' : PROVIDER_NAMES[data.default.provider] + ' key'} below, or pick another model.`} />
          )}
          <LayerCard className="flex flex-wrap items-center gap-x-5 gap-y-3 bg-kumo-base px-5 py-4">
            <div className="grid min-w-48 flex-1 gap-0.5">
              <h2 className="text-lg font-semibold">Default model</h2>
              <p className="text-kumo-subtle">Used by every challenge without a model of its own. <Link href="#/challenges">Pick per challenge</Link></p>
            </div>
            <div className="w-full sm:w-72">
              <ModelPicker
                label="Default model"
                value={data.default}
                lists={lists}
                disabled={choose.busy}
                onChange={(next) => choose.run(async () => { await api('/models/default', 'PUT', next); reload(); }, `The default is now ${next?.model}`)}
              />
            </div>
          </LayerCard>
          <div className="flex items-center justify-between gap-4">
            <h2 className="text-lg font-semibold">Providers</h2>
            <Button loading={refresh.busy} disabled={!lists.lists?.length} onClick={() => refresh.run(lists.reload)}>Reload models</Button>
          </div>
          {data.providers.map((provider) => (
            <ProviderForm
              key={provider.id}
              info={provider}
              list={lists.lists?.find((list) => list.provider === provider.id)}
              onSaved={reload}
            />
          ))}
        </>
      )}
    </Page>
  );
}

function status({ id, ready, key }: ProviderInfo, list?: ModelList): string {
  if (!ready) return id === 'custom' ? 'No server set' : 'No key yet';
  const count = !list ? 'Loading models' : list.error ?? `${list.models.length} ${list.models.length === 1 ? 'model' : 'models'} available`;
  return key === 'environment' ? `${count}. The key comes from the settings file.` : count;
}

function ProviderForm({ info, list, onSaved }: { info: ProviderInfo; list?: ModelList; onSaved: () => void }) {
  const { id } = info;
  const name = PROVIDER_NAMES[id];
  const custom = id === 'custom';
  const [key, setKey] = useState('');
  const [url, setUrl] = useState(info.url);
  const { run, busy } = useAction();
  const save = (body: { key?: string; url?: string }, done: string) =>
    run(async () => { await api('/models/' + id, 'PUT', body); setKey(''); onSaved(); }, done);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void save({ ...(key ? { key } : {}), ...(custom && url !== info.url ? { url } : {}) }, `${name} saved`);
  };
  return (
    <LayerCard className="bg-kumo-base px-5 py-4">
      <form onSubmit={submit} className="grid gap-4">
        <div className="grid gap-0.5">
          <h3 className="font-semibold">{name}</h3>
          <p className="text-kumo-subtle">{ABOUT[id].text} {ABOUT[id].keys && <Link href={ABOUT[id].keys} target="_blank" rel="noreferrer">Get a key</Link>}</p>
        </div>
        {custom && <Input label="Address" placeholder="http://127.0.0.1:8765" spellCheck={false} value={url} onChange={(e) => setUrl(e.target.value)} />}
        <Input
          type="password"
          label={custom ? 'Key, if the server asks for one' : 'API key'}
          autoComplete="new-password"
          placeholder={info.key === 'panel' ? 'Saved. Type to replace it' : ''}
          value={key}
          onChange={(e) => setKey(e.target.value)}
        />
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" variant="primary" loading={busy} disabled={!key && (!custom || url === info.url)}>Save {custom ? 'server' : 'key'}</Button>
          {info.key === 'panel' && <Button disabled={busy} onClick={() => save({ key: '' }, `${name} key removed`)}>Remove key</Button>}
          <p className={list?.error ? 'text-kumo-danger' : 'text-kumo-subtle'} role="status">{status(info, list)}</p>
        </div>
      </form>
    </LayerCard>
  );
}
