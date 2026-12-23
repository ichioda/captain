import { LayerCard, Link, Switch } from '@cloudflare/kumo';
import { api, useAction, useApi, type ModelsInfo, type ServiceInfo } from '../api';
import { ModelPicker, useModelLists } from '../ModelPicker';
import { Page, Waiting } from '../Page';
import { challenge } from '../words';

export function Challenges() {
  const { data, error, reload } = useApi<ServiceInfo[]>('/services');
  const models = useApi<ModelsInfo>('/models');
  const lists = useModelLists(models.data);
  const { run, busy } = useAction();
  return (
    <Page title="Challenges" about="Turn off what you do not need, and pick the model that reads each type. Changes apply to new tasks; running ones finish as they are.">
      {!data ? <Waiting error={error} /> : (
        <LayerCard className="divide-y divide-kumo-hairline bg-kumo-base">
          {data.map(({ id, enabled, model, choice }) => {
            const { name, logo, about, docs } = challenge(id);
            return (
              <div key={id} className="flex flex-wrap items-center gap-x-5 gap-y-3 px-5 py-4">
                {logo && <img src={logo} alt="" className={`size-9 shrink-0 object-contain ${enabled ? '' : 'opacity-40 grayscale'}`} />}
                <div className="grid min-w-48 flex-1 gap-0.5">
                  <h2 className="text-lg font-semibold">{name}</h2>
                  <p className="text-kumo-subtle">
                    {about} {!model && 'Needs no model.'} {docs && <Link href={docs} target="_blank" rel="noreferrer">Fields and limits</Link>}
                  </p>
                </div>
                {model && models.data && (
                  <div className="order-last w-full sm:order-none sm:w-64">
                    <ModelPicker
                      label={`Model for ${name}`}
                      value={choice}
                      fallback={models.data.default}
                      lists={lists}
                      disabled={busy}
                      onChange={(next) => run(async () => { await api('/services/' + id, 'PUT', { choice: next }); reload(); }, `${name} now uses ${next ? next.model : 'the default model'}`)}
                    />
                  </div>
                )}
                <Switch
                  aria-label={name}
                  checked={enabled}
                  disabled={busy}
                  onCheckedChange={(next) => run(async () => { await api('/services/' + id, 'PUT', { enabled: next }); reload(); }, `${name} turned ${next ? 'on' : 'off'}`)}
                />
              </div>
            );
          })}
        </LayerCard>
      )}
    </Page>
  );
}
