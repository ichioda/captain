import { useCallback, useEffect, useState } from 'react';
import { Combobox } from '@cloudflare/kumo';
import { api, type ModelChoice, type ModelsInfo, type Provider } from './api';

export const PROVIDER_NAMES: Record<Provider, string> = { openrouter: 'OpenRouter', liquid: 'Liquid', custom: 'Your server' };

export interface ModelList {
  provider: Provider;
  models: { id: string; price: number | null }[];
  error?: string;
}

/** Loads the model list of every provider that can be called. */
export function useModelLists(info?: ModelsInfo) {
  const [lists, setLists] = useState<ModelList[]>();
  const ready = info?.providers.filter((provider) => provider.ready).map(({ id, key, url }) => [id, key, url].join()).join(' ');
  const load = useCallback(async (refresh = false) => {
    if (ready === undefined) return;
    const providers = ready.split(' ').filter(Boolean).map((part) => part.split(',')[0] as Provider);
    setLists(await Promise.all(providers.map(async (provider): Promise<ModelList> => {
      try {
        return { provider, models: await api(`/models/${provider}/list${refresh ? '?refresh=1' : ''}`) };
      } catch (err) {
        return { provider, models: [], error: (err as Error).message };
      }
    })));
  }, [ready]);
  useEffect(() => { void load(); }, [load]);
  return { lists, reload: () => load(true) };
}

interface Option {
  value: string;
  label: string;
  provider: Provider | null;
  model: string;
  note: string;
}

const optionOf = (provider: Provider, model: string, note = PROVIDER_NAMES[provider]): Option =>
  ({ value: provider + ':' + model, label: model, provider, model, note });
const price = (value: number | null) => (value === null ? '' : value === 0 ? ', free' : `, $${value} per 1M tokens`);

interface Props {
  label: string;
  value: ModelChoice | null;
  /** When set, the default can be picked too. */
  fallback?: ModelChoice;
  lists: ReturnType<typeof useModelLists>;
  disabled?: boolean;
  onChange: (choice: ModelChoice | null) => void;
}

/** Searches every provider's models. An id that no list has can be typed in full. */
export function ModelPicker({ label, value, fallback, lists: { lists }, disabled, onChange }: Props) {
  const [search, setSearch] = useState('');
  const options: Option[] = (lists ?? []).flatMap(({ provider, models }) =>
    models.map((model) => optionOf(provider, model.id, PROVIDER_NAMES[provider] + price(model.price))));
  if (fallback) options.unshift({ value: '', label: `Default (${fallback.model})`, provider: null, model: '', note: 'Set on the Models page' });
  const typed = search.trim();
  if (/^[\w.-]+(\/[\w.:-]+)?$/.test(typed) && !options.some((option) => option.model === typed || option.label === typed)) {
    options.push(...(lists ?? []).map(({ provider }) => optionOf(provider, typed, `Use this id with ${PROVIDER_NAMES[provider]}`)));
  }
  const selected = value ? options.find((option) => option.value === value.provider + ':' + value.model) ?? optionOf(value.provider, value.model) : options[0]?.provider === null ? options[0] : null;

  return (
    <Combobox
      items={options}
      value={selected}
      disabled={disabled}
      isItemEqualToValue={(a: Option, b: Option) => a.value === b.value}
      onInputValueChange={setSearch}
      onValueChange={(next) => {
        const option = next as Option | null;
        if (option && option.value !== selected?.value) onChange(option.provider ? { provider: option.provider, model: option.model } : null);
      }}
    >
      <Combobox.TriggerValue aria-label={label} className="w-full" placeholder="Pick a model">
        <span className="truncate">{selected?.label ?? 'Pick a model'}</span>
      </Combobox.TriggerValue>
      <Combobox.Content align="end" className="w-88 max-w-[calc(100vw-2rem)]">
        <Combobox.Input placeholder="Search or type a model id" aria-label="Search models" />
        <Combobox.Empty>{lists ? 'No model found' : 'Loading models'}</Combobox.Empty>
        <Combobox.List>
          {(option: Option) => (
            <Combobox.Item key={option.value} value={option}>
              <span className="grid min-w-0">
                <span className="truncate">{option.label}</span>
                <span className="truncate text-kumo-subtle">{option.note}</span>
              </span>
            </Combobox.Item>
          )}
        </Combobox.List>
      </Combobox.Content>
    </Combobox>
  );
}
