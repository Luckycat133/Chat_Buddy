import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import { AI_STICKERS, STICKER_PACKS, getCharacterStickers, getPackStickers } from '../data/stickers';
import { STICKER_KEY, STICKER_EVENT, STICKER_CHANNEL, receiveStickerChange } from '../services/storage/stickerAuthority';
import { mutateStickers, readStickerSnapshot } from '../services/storage/stickerStore';

const StickerContext=createContext();
// eslint-disable-next-line react-refresh/only-export-components
export const useSticker=()=>{
    const context=useContext(StickerContext);
    if (!context) throw new Error('useSticker must be used within a StickerProvider');
    return context;
};
const UNREADABLE=Object.freeze({favorites:[],recentlyUsed:[],hasRetainedIssues:false});
function readState() {
    try {return {snapshot:readStickerSnapshot(),readFailed:false};}
    catch {return {snapshot:null,readFailed:true};}
}
export const StickerProvider=({children})=>{
    const [{snapshot,readFailed},publish]=useState(readState);
    const {favorites,recentlyUsed,hasRetainedIssues}=snapshot?.view||UNREADABLE;
    const retryStickerRead=useCallback(()=>{
        const state=readState();
        publish(state);
        return state.snapshot;
    },[]);
    useEffect(()=>{
        const refresh=()=>retryStickerRead();
        const storageChanged=event=>{if(event.key===STICKER_KEY||event.key===null)refresh();};
        const visible=()=>{if(!document.hidden)refresh();};
        globalThis.addEventListener(STICKER_EVENT,refresh);
        globalThis.addEventListener('storage',storageChanged);
        globalThis.addEventListener('focus',refresh);
        document.addEventListener('visibilitychange',visible);
        let channel;
        try {
            if(typeof BroadcastChannel==='function'){
                channel=new BroadcastChannel(STICKER_CHANNEL);
                channel.onmessage=event=>{if(receiveStickerChange(event.data))refresh();};
            }
        } catch { /* storage and focus refresh remain available */ }
        return ()=>{
            globalThis.removeEventListener(STICKER_EVENT,refresh);
            globalThis.removeEventListener('storage',storageChanged);
            globalThis.removeEventListener('focus',refresh);
            document.removeEventListener('visibilitychange',visible);
            channel?.close();
        };
    },[retryStickerRead]);

    const submit=useCallback((op,opened=snapshot,signal)=>mutateStickers(opened,op,signal),[snapshot]);
    const setFavorite=useCallback((packId,stickerId,value,opened,signal)=>
        submit({kind:'favorite',packId,stickerId,value},opened,signal),[submit]);
    const addFavorite=useCallback((packId,stickerId,opened,signal)=>setFavorite(packId,stickerId,true,opened,signal),[setFavorite]);
    const removeFavorite=useCallback((packId,stickerId,opened,signal)=>setFavorite(packId,stickerId,false,opened,signal),[setFavorite]);
    // The third historical argument remains accepted; catalog identity, not
    // the caller's copied emoji, determines the canonical stored payload.
    const addRecentlyUsed=useCallback((packId,stickerId,_emoji,opened,signal)=>
        submit({kind:'recent',packId,stickerId},opened,signal),[submit]);
    const isFavorite=useCallback((packId,stickerId)=>favorites.some(row=>row.packId===packId&&row.stickerId===stickerId),[favorites]);
    const getFavorites=useCallback(()=>favorites,[favorites]);
    const getRecentlyUsed=useCallback(()=>recentlyUsed,[recentlyUsed]);
    const getAllPacks=useCallback(()=>STICKER_PACKS,[]);
    const value=useMemo(()=>({
        stickerPacks:STICKER_PACKS,aiStickers:AI_STICKERS,getAllPacks,getAIStickers:getCharacterStickers,getPackStickers,
        stickerSnapshot:snapshot,stickerReadFailed:readFailed,hasRetainedIssues,retryStickerRead,
        favorites,setFavorite,addFavorite,removeFavorite,isFavorite,getFavorites,recentlyUsed,addRecentlyUsed,getRecentlyUsed,
    }),[getAllPacks,snapshot,readFailed,hasRetainedIssues,retryStickerRead,favorites,setFavorite,addFavorite,removeFavorite,isFavorite,getFavorites,recentlyUsed,addRecentlyUsed,getRecentlyUsed]);
    return <StickerContext.Provider value={value}>{children}</StickerContext.Provider>;
};
