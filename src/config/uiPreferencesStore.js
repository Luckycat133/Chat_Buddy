import { withLocalDataMutation } from './localBackupStore.js';
import { sanitizeImageURL } from '../utils/sanitizeUtils.js';
import { UI_LANGUAGE_KEY, AI_LANGUAGE_KEY, THEME_KEY, preferenceEpoch, notifyPreferencesChanged } from './preferenceAuthority.js';

// Chat background options
export const CHAT_BACKGROUNDS = [
    { id: 'default', name: '默认', name_en: 'Default', value: null },
    { id: 'gradient_blue', name: '蓝色渐变', name_en: 'Blue Gradient', value: 'linear-gradient(135deg, #667eea 0%, #764ba2 100%)' },
    { id: 'gradient_pink', name: '粉色渐变', name_en: 'Pink Gradient', value: 'linear-gradient(135deg, #f093fb 0%, #f5576c 100%)' },
    { id: 'gradient_green', name: '绿色渐变', name_en: 'Green Gradient', value: 'linear-gradient(135deg, #11998e 0%, #38ef7d 100%)' },
    { id: 'gradient_sunset', name: '日落', name_en: 'Sunset', value: 'linear-gradient(135deg, #fa709a 0%, #fee140 100%)' },
    { id: 'gradient_ocean', name: '海洋', name_en: 'Ocean', value: 'linear-gradient(135deg, #2193b0 0%, #6dd5ed 100%)' },
    { id: 'pattern_dots', name: '波点', name_en: 'Dots', value: 'radial-gradient(circle, #e0e0e0 1px, transparent 1px)', bgSize: '20px 20px' },
    { id: 'pattern_stars', name: '星空', name_en: 'Starry', value: 'linear-gradient(135deg, #0c1830 0%, #1a2a50 100%)' },
];

export const DEFAULT_THEME = {
    mode: 'system', // 'light' | 'dark' | 'system'
    oledEnabled: false,
    chatBackground: 'default',
    customBackground: null, // base64 image
    accentColor: null, // custom primary color
    animationIntensity: 'standard', // 'none' | 'subtle' | 'standard' | 'intense'
    bubbleStyle: 'rounded', // 'rounded' | 'square' | 'tail' | 'minimal'
};

export const UI_SYSTEM_SENTINEL='__not_set__';
const LOCK='chat-buddy:presentation-preferences';
const object=value=>!!value&&typeof value==='object'&&!Array.isArray(value);
const own=(record,key)=>record&&Object.hasOwn(record,key)?record[key]:undefined;
const failure=error=>({ok:false,error});
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
let queue=Promise.resolve();
const BACKGROUND_IDS=new Set([...CHAT_BACKGROUNDS.map(row=>row.id),'custom']);
const ENUMS={
    mode:['light','dark','system'],
    animationIntensity:['none','subtle','standard','intense'],
    bubbleStyle:['rounded','square','tail','minimal'],
};
function normalizeHex(value) {
    if(value===null)return null;
    if(typeof value!=='string')return undefined;
    if(/^#[\da-f]{6}$/i.test(value))return value;
    if(/^#[\da-f]{3}$/i.test(value))return '#'+value.slice(1).split('').map(char=>char+char).join('');
    return undefined;
}
function normalizeThemeField(field,value) {
    if(Object.hasOwn(ENUMS,field))return ENUMS[field].includes(value)?value:undefined;
    if(field==='oledEnabled')return typeof value==='boolean'?value:undefined;
    if(field==='chatBackground')return BACKGROUND_IDS.has(value)?value:undefined;
    if(field==='accentColor')return normalizeHex(value);
    if(field==='customBackground')return value===null?null:(sanitizeImageURL(value)||undefined);
    return undefined;
}
function projectTheme(record) {
    const theme={...DEFAULT_THEME};
    let retainedIssues=record===null;
    for(const field of Object.keys(DEFAULT_THEME)){
        if(!record||!Object.hasOwn(record,field))continue;
        const normalized=normalizeThemeField(field,record[field]);
        if(normalized===undefined)retainedIssues=true;
        else theme[field]=normalized;
    }
    return {theme,retainedIssues};
}
function parseTheme(raw) {
    if(raw===null)return {};
    if(raw===undefined)return null;
    try {const value=JSON.parse(raw);return object(value)?value:null;}catch{return null;}
}
function projectLocale(raw,ai=false) {
    if(raw===null)return {value:ai?'auto':'system',retainedIssues:false};
    if(raw===undefined)return {value:ai?'auto':'system',retainedIssues:true};
    let value;
    try {value=JSON.parse(raw);}catch{value=raw;}
    if(['en','zh'].includes(value))return {value,retainedIssues:false};
    if(ai&&value==='auto')return {value,retainedIssues:false};
    if(!ai&&(value===UI_SYSTEM_SENTINEL||value==='system'))return {value:'system',retainedIssues:false};
    return {value:ai?'auto':'system',retainedIssues:true};
}
function readRaw(key) {
    try{return localStorage.getItem(key);}catch{return undefined;}
}
export function readUiPreferenceSnapshot() {
    const raw={ui:readRaw(UI_LANGUAGE_KEY),ai:readRaw(AI_LANGUAGE_KEY),theme:readRaw(THEME_KEY)};
    const themeRecord=parseTheme(raw.theme);
    const theme=projectTheme(themeRecord);
    const ui=projectLocale(raw.ui),ai=projectLocale(raw.ai,true);
    return {raw,epoch:preferenceEpoch(),view:{
        theme:theme.theme,uiLanguage:ui.value,aiLanguage:ai.value,
        themeRetainedIssues:theme.retainedIssues,languageRetainedIssues:ui.retainedIssues||ai.retainedIssues,
        themeReadFailed:themeRecord===null,languageReadFailed:raw.ui===undefined||raw.ai===undefined,
    }};
}
export function sameUiPreferenceSnapshot(a,b) {
    return a.epoch===b.epoch&&a.raw.ui===b.raw.ui&&a.raw.ai===b.raw.ai&&a.raw.theme===b.raw.theme;
}
function guarded(work,signal) {
    return withLocalDataMutation(()=>{
        if(signal?.aborted)throw new DOMException('cancelled','AbortError');
        const locks=globalThis.navigator?.locks;
        if(typeof locks?.request==='function')return signal?locks.request(LOCK,{signal},work):locks.request(LOCK,work);
        const result=queue.catch(()=>{}).then(work);queue=result.catch(()=>{});return result;
    });
}

/** An immediate preference action patches only its owned field(s) on the
 * current persisted record. Existing imported keys never get resurrected from
 * a stale cached object. Native Web Locks coordinate with backup maintenance
 * and other tabs; absent Web Locks, serialization is same-tab only. */
export async function mutateUiPreferences(opened,operation,signal) {
    try{
        return await guarded(()=>{
            if(signal?.aborted)return failure('preferences_cancelled');
            if(!opened||opened.epoch!==preferenceEpoch())return failure('preferences_conflict');
            const current=readUiPreferenceSnapshot();
            const key=operation.kind==='theme'?'theme':operation.kind==='ui'||operation.kind==='toggleUi'?'ui':operation.kind==='ai'?'ai':null;
            if(!key)return failure('preferences_invalid_value');
            if(opened.raw[key]===undefined||current.raw[key]===undefined)return failure('preferences_read_failed');
            if(opened.raw[key]!==null&&current.raw[key]===null)return failure('preferences_conflict');
            let storedKey,next;
            if(key==='theme'){
                storedKey=THEME_KEY;
                const record=parseTheme(current.raw.theme);
                if(!record)return failure('preferences_read_failed');
                // Explicit long-lived controls can provide their original
                // field receipt. Immediate cycles use the latest locked view.
                if(operation.expected&&Object.entries(operation.expected).some(([field,value])=>!same(current.view.theme[field],value)))return failure('preferences_conflict');
                const requested=typeof operation.patch==='function'?operation.patch(current.view.theme):operation.patch;
                if(!object(requested))return failure('preferences_invalid_value');
                const patch={};
                for(const [field,value] of Object.entries(requested)){
                    const normalized=normalizeThemeField(field,value);
                    if(normalized===undefined)return failure('preferences_invalid_value');
                    if(!same(own(record,field),normalized))patch[field]=normalized;
                }
                if(!Object.keys(patch).length)return {ok:true,snapshot:current};
                next=JSON.stringify({...(current.raw.theme===null?DEFAULT_THEME:record),...patch});
            }else{
                storedKey=key==='ui'?UI_LANGUAGE_KEY:AI_LANGUAGE_KEY;
                const resolved=current.view.uiLanguage==='system'?operation.systemLanguage:current.view.uiLanguage;
                const value=operation.kind==='toggleUi'?(resolved==='en'?'zh':'en'):operation.value;
                if(!(key==='ui'?['en','zh','system']:['en','zh','auto']).includes(value))return failure('preferences_invalid_value');
                next=JSON.stringify(value==='system'?UI_SYSTEM_SENTINEL:value);
            }
            if(current.raw[key]===next)return {ok:true,snapshot:current};
            localStorage.setItem(storedKey,next);
            // A subsequent refresh failure cannot invalidate an acknowledged
            // localStorage write or turn the operation into a blind retry.
            notifyPreferencesChanged();
            return {ok:true};
        },signal);
    }catch(error){
        return failure(signal?.aborted||error?.name==='AbortError'?'preferences_cancelled':
            error?.message==='local_data_busy'?'local_data_busy':'preferences_storage_failed');
    }
}
