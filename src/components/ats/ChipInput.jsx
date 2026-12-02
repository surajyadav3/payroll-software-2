import { useId, useState } from 'react';

/**
 * Type a value and press Enter (or comma) to add it as a chip; paste a
 * comma-separated list to add several. Backspace on an empty box removes
 * the last chip.
 */
export default function ChipInput({ value = [], onChange, suggestions = [], placeholder = 'Type and press Enter', max = 40 }) {
  const [draft, setDraft] = useState('');
  const listId = useId();

  const addMany = (raw) => {
    const parts = String(raw).split(/[,\n;]/).map((s) => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const have = new Set(value.map((v) => v.toLowerCase()));
    const next = [...value];
    for (const p of parts) {
      if (next.length >= max) break;
      if (!have.has(p.toLowerCase())) { next.push(p.slice(0, 80)); have.add(p.toLowerCase()); }
    }
    onChange(next);
    setDraft('');
  };

  return (
    <div className="ats-chip-input" onClick={(e) => e.currentTarget.querySelector('input')?.focus()}>
      {value.map((v) => (
        <span key={v} className="ats-chip">
          {v}
          <button type="button" aria-label={`Remove ${v}`} onClick={(e) => { e.stopPropagation(); onChange(value.filter((x) => x !== v)); }}>×</button>
        </span>
      ))}
      <input
        list={suggestions.length ? listId : undefined}
        value={draft}
        placeholder={value.length ? '' : placeholder}
        onChange={(e) => {
          const v = e.target.value;
          if (/[,;]/.test(v)) addMany(v); else setDraft(v);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') { e.preventDefault(); addMany(draft); }
          else if (e.key === 'Backspace' && !draft && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={() => draft.trim() && addMany(draft)}
        onPaste={(e) => {
          const t = e.clipboardData.getData('text');
          if (/[,\n;]/.test(t)) { e.preventDefault(); addMany(t); }
        }}
      />
      {suggestions.length > 0 && (
        <datalist id={listId}>
          {suggestions.filter((s) => !value.includes(s)).map((s) => <option key={s} value={s} />)}
        </datalist>
      )}
    </div>
  );
}
