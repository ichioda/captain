import { Input } from '@cloudflare/kumo';

/** The six digits of an authenticator app. */
export function CodeInput({ value, onChange, error, autoFocus }: { value: string; onChange: (value: string) => void; error?: string; autoFocus?: boolean }) {
  return (
    <Input
      label="Code from your authenticator app"
      autoComplete="one-time-code"
      inputMode="numeric"
      pattern="\s*(\d\s*){6}"
      title="Six digits"
      maxLength={10}
      required
      autoFocus={autoFocus}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      error={error}
      variant={error ? 'error' : 'default'}
    />
  );
}
