import React, { useLayoutEffect, useRef } from 'react';
import { useTheme } from '../context/ThemeContext';
import { useLanguage } from '../context/LanguageContext';
import { RotateCcw, Pipette } from 'lucide-react';
import { cn } from '../utils/cn';

const PRESETS = [
    { id: 'default', hex: '#ca8a04', labelKey: 'accent_default' },
    { id: 'coral', hex: '#ff7e9d', labelKey: 'accent_coral' },
    { id: 'lavender', hex: '#b8a4e3', labelKey: 'accent_lavender' },
    { id: 'mint', hex: '#7ddfc3', labelKey: 'accent_mint' },
    { id: 'sky', hex: '#7dc4ff', labelKey: 'accent_sky' },
    { id: 'gold', hex: '#ffd666', labelKey: 'accent_gold' },
    { id: 'rose', hex: '#f472b6', labelKey: 'accent_rose' },
    { id: 'indigo', hex: '#818cf8', labelKey: 'accent_indigo' },
];

export default function AccentColorPicker({ disabled = false }) {
    const { theme, themeSnapshot, themeReadFailed, themePreferencePending, setAccentColor, resetAccentColor } = useTheme();
    const { t } = useLanguage();
    const colorInputRef = useRef(null);
    const opened = useRef(null), queue = useRef(Promise.resolve()), generation = useRef(0);
    const unavailable = disabled || themeReadFailed;
    const discard = () => { opened.current=null;queue.current=Promise.resolve(); };
    const createSession=()=>({snapshot:themeSnapshot,expected:theme.accentColor,token:++generation.current,blocked:false});
    useLayoutEffect(()=>()=>{opened.current=null;},[]);

    const currentColor = theme.accentColor || PRESETS[0].hex;
    const isDefault = !theme.accentColor;

    const handlePreset = (preset) => {
        discard();
        if (preset.id === 'default') {
            resetAccentColor();
        } else {
            setAccentColor(preset.hex);
        }
    };

    const handleCustom = e => {
        if(unavailable)return;
        const value=e.target.value,owner=opened.current||(opened.current=createSession());
        if(owner.blocked)return;
        const token=owner.token;
        // A native picker can emit several changes while still open. Advance
        // only its acknowledged field receipt. An import, clear, other-tab
        // color edit or failed write fences the remainder of that old session.
        queue.current=queue.current.then(async()=>{
            const current=opened.current;
            if(current?.token!==token||current.blocked)return;
            const receipt=await setAccentColor(value,current.snapshot,{accentColor:current.expected});
            if(opened.current?.token!==token)return;
            opened.current={...current,expected:receipt?.ok?value:current.expected,blocked:!receipt?.ok};
        }).catch(()=>{
            const current=opened.current;
            if(current?.token===token)opened.current={...current,blocked:true};
        });
    };
    const openCustom = () => {
        discard();
        opened.current=createSession();
        colorInputRef.current?.click();
    };

    const isSelected = (preset) => {
        if (preset.id === 'default' && isDefault) return true;
        if (preset.id !== 'default' && !isDefault && theme.accentColor?.toLowerCase() === preset.hex.toLowerCase()) return true;
        return false;
    };

    const isCustomColor = !isDefault && !PRESETS.some(p => p.hex.toLowerCase() === currentColor.toLowerCase());

    return (
        <div className="glass-crystal rounded-[var(--radius-xl)] p-5 shadow-floating">
            <div className="flex items-center justify-between mb-4">
                <div>
                    <h3 className="text-sm font-semibold text-[var(--color-text-main)]">
                        {t('accent_color')}
                    </h3>
                    <p className="text-xs text-[var(--color-text-muted)] mt-0.5">
                        {t('accent_color_desc')}
                    </p>
                </div>
                {!isDefault && (
                    <button
                        onClick={() => { discard();resetAccentColor(); }}
                        disabled={unavailable || themePreferencePending}
                        className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium
                            text-[var(--color-text-muted)] hover:text-[var(--color-text-main)]
                            hover:bg-[var(--color-bg-hover)] transition-all duration-200"
                        title={t('accent_reset')}
                    >
                        <RotateCcw size={14} />
                        {t('accent_reset')}
                    </button>
                )}
            </div>

            <div className="flex items-center gap-3 flex-wrap">
                {PRESETS.map((preset) => (
                    <button
                        key={preset.id}
                        onClick={() => handlePreset(preset)}
                        disabled={unavailable || themePreferencePending}
                        aria-pressed={isSelected(preset)}
                        className={cn(
                            "w-11 h-11 rounded-full transition-all duration-300 relative",
                            "hover:scale-110 active:scale-95",
                            isSelected(preset) && "ring-2 ring-offset-2 ring-offset-[var(--color-bg-card)] ring-[var(--color-text-main)] scale-110"
                        )}
                        style={{ backgroundColor: preset.hex }}
                        title={t(preset.labelKey)}
                        aria-label={t(preset.labelKey)}
                    />
                ))}

                {/* Custom color picker */}
                <button
                    onClick={openCustom}
                    disabled={unavailable || themePreferencePending}
                    className={cn(
                        "w-11 h-11 rounded-full transition-all duration-300 relative",
                        "border-2 border-dashed border-[var(--color-border)]",
                        "hover:scale-110 active:scale-95 flex items-center justify-center",
                        "hover:border-[var(--color-primary)]",
                        isCustomColor && "ring-2 ring-offset-2 ring-offset-[var(--color-bg-card)] ring-[var(--color-text-main)] scale-110"
                    )}
                    style={isCustomColor ? { backgroundColor: currentColor, borderStyle: 'solid', borderColor: currentColor } : {}}
                    title={t('accent_custom')}
                    aria-label={t('accent_custom')}
                >
                    {!isCustomColor && <Pipette size={14} className="text-[var(--color-text-muted)]" />}
                </button>
                <input
                    ref={colorInputRef}
                    type="color"
                    value={currentColor}
                    onChange={handleCustom}
                    disabled={unavailable}
                    className="sr-only"
                    aria-label={t('accent_custom')}
                />
            </div>
        </div>
    );
}
