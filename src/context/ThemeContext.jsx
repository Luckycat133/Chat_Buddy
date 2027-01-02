import React, { createContext, useContext, useCallback, useEffect, useLayoutEffect, useState, useRef, useMemo } from 'react';
import { useUiPreferences } from '../hooks/useUiPreferences';
import { CHAT_BACKGROUNDS } from '../config/uiPreferencesStore';
import { computeAccentPalette } from '../utils/colorUtils';

const ThemeContext=createContext();
const DARK_QUERY='(prefers-color-scheme: dark)';
const PALETTE_FIELDS={
    '--color-primary':'primary','--color-primary-hover':'hover','--color-primary-active':'active',
    '--color-primary-light':'light','--color-primary-softer':'softer','--color-primary-glow':'glow','--color-on-primary':'onPrimary',
};
function matches(query){
    try{return window.matchMedia?.(query)?.matches===true;}catch{return false;}
}
function applyMode(doc,mode,oled){
    doc.classList.toggle('dark',mode==='dark');
    doc.classList.toggle('oled',mode==='dark'&&oled);
}
// eslint-disable-next-line react-refresh/only-export-components
export const useTheme=()=>{
    const context=useContext(ThemeContext);
    if(!context)throw new Error('useTheme must be used within a ThemeProvider');
    return context;
};
export const ThemeProvider=({children})=>{
    const {snapshot,submit,preferencePending,preferenceError,retryPreferences}=useUiPreferences();
    const {theme,themeRetainedIssues,themeReadFailed}=snapshot.view;
    const [systemPrefersDark,setSystemPrefersDark]=useState(()=>matches(DARK_QUERY));
    useEffect(()=>{
        let query;
        try{query=window.matchMedia?.(DARK_QUERY);}catch{return undefined;}
        if(!query)return undefined;
        const changed=event=>setSystemPrefersDark(event.matches===true);
        if(typeof query.addEventListener==='function'){
            query.addEventListener('change',changed);return()=>query.removeEventListener('change',changed);
        }
        query.addListener?.(changed);return()=>query.removeListener?.(changed);
    },[]);
    const resolvedMode=theme.mode==='system'?(systemPrefersDark?'dark':'light'):theme.mode;
    const previousMode=useRef(resolvedMode);
    useLayoutEffect(()=>{
        const doc=document.documentElement;
        let active=true;
        const apply=()=>{if(active)applyMode(doc,resolvedMode,theme.oledEnabled);};
        const animate=previousMode.current!==resolvedMode&&theme.animationIntensity!=='none'&&!matches('(prefers-reduced-motion: reduce)');
        previousMode.current=resolvedMode;
        let transition,timer,cssTransition=false;
        if(!animate)apply();
        else if(typeof document.startViewTransition==='function'){
            try{
                transition=document.startViewTransition(apply);
                transition?.ready?.catch(()=>{});
                transition?.finished?.catch(()=>{});
                transition?.updateCallbackDone?.catch(apply);
                // The committed DOM must remain correct even if an optional
                // native transition never calls its deferred update.
                timer=setTimeout(apply,600);
            }catch{apply();}
        }else{
            cssTransition=true;doc.classList.add('theme-transitioning');apply();
            timer=setTimeout(()=>{if(active)doc.classList.remove('theme-transitioning');},600);
        }
        return()=>{
            active=false;clearTimeout(timer);
            if(cssTransition)doc.classList.remove('theme-transitioning');
            try{transition?.skipTransition?.();}catch{/* optional animation */}
        };
    },[resolvedMode,theme.oledEnabled,theme.animationIntensity]);
    useLayoutEffect(()=>{
        const style=document.documentElement.style;
        const palette=theme.accentColor?computeAccentPalette(theme.accentColor):null;
        for(const [property,key] of Object.entries(PALETTE_FIELDS)){
            if(palette)style.setProperty(property,palette[key]);else style.removeProperty(property);
        }
    },[theme.accentColor]);
    useLayoutEffect(()=>{
        const doc=document.documentElement;
        doc.classList.remove('anim-none','anim-subtle','anim-standard','anim-intense');
        doc.classList.add(`anim-${theme.animationIntensity}`);
    },[theme.animationIntensity]);

    const patchTheme=useCallback((patch,opened,expected)=>submit({kind:'theme',patch,expected},opened),[submit]);
    const toggleDarkMode=useCallback(()=>patchTheme(current=>({mode:current.mode==='system'?'light':current.mode==='light'?'dark':'system'})),[patchTheme]);
    const setDarkMode=useCallback(isDark=>patchTheme({mode:isDark?'dark':'light'}),[patchTheme]);
    const setThemeMode=useCallback(mode=>patchTheme({mode}),[patchTheme]);
    const toggleOLEDMode=useCallback(()=>patchTheme(current=>({oledEnabled:!current.oledEnabled})),[patchTheme]);
    const setOLEDMode=useCallback(enabled=>patchTheme({oledEnabled:Boolean(enabled)}),[patchTheme]);
    const setChatBackground=useCallback(backgroundId=>patchTheme({chatBackground:backgroundId,customBackground:null}),[patchTheme]);
    const setCustomBackground=useCallback(imageBase64=>patchTheme({chatBackground:'custom',customBackground:imageBase64}),[patchTheme]);
    const getChatBackgroundStyle=useCallback(()=>{
        if(theme.chatBackground==='custom'&&theme.customBackground)return {
            backgroundImage:`url(${JSON.stringify(theme.customBackground)})`,backgroundSize:'cover',backgroundPosition:'center',
        };
        const bg=CHAT_BACKGROUNDS.find(row=>row.id===theme.chatBackground);
        return bg?.value?{background:bg.value,backgroundSize:bg.bgSize||'cover'}:{};
    },[theme.chatBackground,theme.customBackground]);
    const setAccentColor=useCallback((accentColor,opened,expected)=>patchTheme({accentColor},opened,expected),[patchTheme]);
    const resetAccentColor=useCallback(()=>setAccentColor(null),[setAccentColor]);
    const setAnimationIntensity=useCallback(animationIntensity=>patchTheme({animationIntensity}),[patchTheme]);
    const setBubbleStyle=useCallback(bubbleStyle=>patchTheme({bubbleStyle}),[patchTheme]);
    const value=useMemo(()=>({
        theme,themeSnapshot:snapshot,themeRetainedIssues,themeReadFailed,themePreferencePending:preferencePending,themePreferenceError:preferenceError,
        retryThemePreferences:retryPreferences,isDarkMode:resolvedMode==='dark',themeMode:theme.mode,resolvedMode,oledEnabled:theme.oledEnabled,
        toggleDarkMode,setDarkMode,setThemeMode,toggleOLEDMode,setOLEDMode,
        chatBackgrounds:CHAT_BACKGROUNDS,setChatBackground,setCustomBackground,getChatBackgroundStyle,setAccentColor,resetAccentColor,
        animationIntensity:theme.animationIntensity,setAnimationIntensity,bubbleStyle:theme.bubbleStyle,setBubbleStyle,
    }),[theme,snapshot,themeRetainedIssues,themeReadFailed,preferencePending,preferenceError,retryPreferences,resolvedMode,
        toggleDarkMode,setDarkMode,setThemeMode,toggleOLEDMode,setOLEDMode,setChatBackground,setCustomBackground,getChatBackgroundStyle,
        setAccentColor,resetAccentColor,setAnimationIntensity,setBubbleStyle]);
    return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};
