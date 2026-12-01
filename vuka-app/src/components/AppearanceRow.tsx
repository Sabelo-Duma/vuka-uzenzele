import { Card } from './ui';
import { Icon } from './Icon';
import { useTheme } from '../providers/ThemeProvider';
import { useT } from '../providers/LanguageProvider';

/**
 * Light or dark, as a setting on the Me page.
 *
 * On a phone the sun/moon button also sits in the top bar. On a computer it
 * used to sit at the foot of the sidebar under an "Appearance" label that
 * also covered the bell and the owner's people button, which read as if
 * notifications were part of the look of the app (reported 2026-12-01). The
 * sidebar is for going places; this is where the setting lives.
 */
export function AppearanceRow() {
  const { resolved, toggle } = useTheme();
  const t = useT();
  const dark = resolved === 'dark';
  return (
    <button onClick={toggle} role="switch" aria-checked={dark} className="w-full text-left mb-2.5 active:scale-[.99] transition">
      <Card className="p-3.5 flex gap-3.5 items-center cursor-pointer hover:bg-surface-2 hover:border-faint transition">
        <span className="grid place-items-center w-10 h-10 rounded-xl bg-surface-2 text-ink shrink-0" aria-hidden="true"><Icon name={dark ? 'moon' : 'sun'} size={20} /></span>
        <div className="flex-1"><b className="text-small text-ink block">{t('me.theme')}</b><div className="text-small text-dim mt-0.5">{t(dark ? 'me.themeDarkOn' : 'me.themeLightOn')}</div></div>
        <span aria-hidden="true" className={`relative inline-block w-10 h-6 rounded-full transition ${dark ? 'bg-verified' : 'bg-line'}`}>
          <span className={`absolute top-0.5 left-0.5 w-5 h-5 rounded-full bg-white shadow transition-transform ${dark ? 'translate-x-4' : ''}`} />
        </span>
      </Card>
    </button>
  );
}
