import { NATIVE_PRESETS } from '../lib/launchMode';

/**
 * Compact preset dropdown for native stream sessions (Gallery cards & modal).
 * Stops click propagation so selecting a preset never opens a parent card/modal.
 */
export default function NativePresetSelect({ value, onChange, disabled = false, theme = 'dark', className = '' }) {
  const palette = theme === 'dark'
    ? 'bg-gray-800 text-gray-200 border-gray-700 hover:border-gray-500'
    : 'bg-gray-50 dark:bg-gray-800 text-gray-800 dark:text-gray-100 border-gray-300 dark:border-gray-600';
  return (
    <select
      value={value}
      disabled={disabled}
      aria-label="Native stream preset"
      data-testid="native-preset-select"
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => {
        e.stopPropagation();
        onChange(e.target.value);
      }}
      className={`rounded-md border text-xs font-medium px-2 py-1 focus:outline-none focus:ring-1 focus:ring-emerald-500 disabled:opacity-50 cursor-pointer ${palette} ${className}`}
    >
      {NATIVE_PRESETS.map((p) => (
        <option key={p.id} value={p.id}>{p.label}</option>
      ))}
    </select>
  );
}
