import { Monitor, Moon, Sun } from 'lucide-react';
import type { ThemePreference } from '../theme';

interface Props {
  preference: ThemePreference;
  onChange: (next: ThemePreference) => void;
}

export function ThemeSwitcher({ preference, onChange }: Props) {
  return (
    <div className="theme-switcher" role="group" aria-label="Background theme">
      <button
        type="button"
        className={`theme-option ${preference === 'system' ? 'active' : ''}`}
        onClick={() => onChange('system')}
        title="Follow system appearance (default)"
      >
        <Monitor size={13} /> System
      </button>
      <button
        type="button"
        className={`theme-option ${preference === 'light' ? 'active' : ''}`}
        onClick={() => onChange('light')}
        title="Light background"
      >
        <Sun size={13} /> Light
      </button>
      <button
        type="button"
        className={`theme-option ${preference === 'dark' ? 'active' : ''}`}
        onClick={() => onChange('dark')}
        title="Dark background"
      >
        <Moon size={13} /> Dark
      </button>
    </div>
  );
}
