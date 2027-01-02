import React, { createContext, useContext, useMemo, useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { LOCALES } from '../data/locales';
import { useUiPreferences } from '../hooks/useUiPreferences';

const LanguageContext=createContext();
function detectBrowserLanguage(){
    try {
        const browserLanguage=navigator.language||navigator.userLanguage||'en';
        return typeof browserLanguage==='string'&&browserLanguage.toLowerCase().startsWith('zh')?'zh':'en';
    }catch{return 'en';}
}
// eslint-disable-next-line react-refresh/only-export-components
export const useLanguage=()=>{
    const context=useContext(LanguageContext);
    if(!context)throw new Error('useLanguage must be used within a LanguageProvider');
    return context;
};
export const LanguageProvider=({children})=>{
    const {snapshot,submit,preferencePending,preferenceError,retryPreferences}=useUiPreferences();
    const {uiLanguage:uiLanguageChoice,aiLanguage,languageRetainedIssues,languageReadFailed}=snapshot.view;
    const [systemLanguage,setSystemLanguage]=useState(detectBrowserLanguage);
    useEffect(()=>{
        const refresh=()=>setSystemLanguage(detectBrowserLanguage());
        globalThis.addEventListener('languagechange',refresh);
        return()=>globalThis.removeEventListener('languagechange',refresh);
    },[]);
    const language=uiLanguageChoice==='system'?systemLanguage:uiLanguageChoice;
    useLayoutEffect(()=>{document.documentElement.lang=language==='zh'?'zh-CN':'en';},[language]);
    const setLanguage=useCallback(value=>submit({kind:'ui',value}),[submit]);
    const toggleLanguage=useCallback(()=>submit({kind:'toggleUi',systemLanguage:detectBrowserLanguage()}),[submit]);
    const setAiLanguage=useCallback(value=>submit({kind:'ai',value}),[submit]);
    const t=useCallback((key,params)=>{
        const template=LOCALES[language]?.[key]||key;
        return params?template.replace(/\{(\w+)\}/g,(_,name)=>params[name]!==undefined?params[name]:`{${name}}`):template;
    },[language]);
    const resolvedAiLanguage=aiLanguage==='auto'?language:aiLanguage;
    const value=useMemo(()=>({
        language,uiLanguageChoice,setLanguage,toggleLanguage,t,aiLanguage,setAiLanguage,resolvedAiLanguage,
        languageRetainedIssues,languageReadFailed,languagePreferencePending:preferencePending,languagePreferenceError:preferenceError,retryLanguagePreferences:retryPreferences,
    }),[language,uiLanguageChoice,setLanguage,toggleLanguage,t,aiLanguage,setAiLanguage,resolvedAiLanguage,
        languageRetainedIssues,languageReadFailed,preferencePending,preferenceError,retryPreferences]);
    return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
};
