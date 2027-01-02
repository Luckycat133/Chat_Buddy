import React, { useState, useRef, useEffect, useCallback } from 'react';
import { X, Image as ImageIcon, MapPin, Eye, ChevronDown, Check } from 'lucide-react';
import { useMoments } from '../context/MomentsContext';
import { useUser } from '../../../context/UserContext';
import ProfileAvatar from '../../../components/ProfileAvatar';
import { useLanguage } from '../../../context/LanguageContext';
import { cn } from '../../../utils/cn';
import { useFocusTrap } from '../../../hooks/useFocusTrap';
import {useMomentDraftSession} from './useMomentDraftSession';
import {localMomentsError} from '../services/localMomentsErrors';
import {decodeMomentPhoto} from '../services/momentsMediaService';

const PRESET_LOCATIONS = [
    { en: 'Home', zh: '家里' },
    { en: 'Office', zh: '办公室' },
    { en: 'Café', zh: '咖啡厅' },
    { en: 'Restaurant', zh: '餐厅' },
    { en: 'Park', zh: '公园' },
    { en: 'Gym', zh: '健身房' },
    { en: 'Shopping Mall', zh: '商场' },
    { en: 'Movie Theater', zh: '电影院' },
    { en: 'Beach', zh: '海边' },
    { en: 'Travel ✈️', zh: '旅行中 ✈️' },
];

const VISIBILITY_OPTIONS = [
    { value: 'public', icon: '🌍', en: 'Public', zh: '公开' },
    { value: 'partial', icon: '👥', en: 'Selected friends', zh: '部分可见' },
    { value: 'hidden', icon: '🚫', en: 'Hide from...', zh: '不给谁看' },
    { value: 'private', icon: '🔒', en: 'Only me', zh: '仅自己可见' },
];

const CLOUD_VISIBILITY_OPTIONS = [
    { value: 'public', icon: '🌍', en: 'This social graph', zh: '当前社交图可见' },
    { value: 'familiar', icon: '👥', en: 'Accepted friends', zh: '已接受好友可见' },
    { value: 'private', icon: '🔒', en: 'Only me', zh: '仅自己可见' },
];

export default function PostComposer({ isOpen, onClose, initialPrompt = '' }) {
    if (!isOpen) return null;

    return <PostComposerForm onClose={onClose} initialPrompt={initialPrompt} />;
}

function PostComposerForm({ onClose, initialPrompt }) {
    const { createPost, draft, saveDraft, clearDraft, cloudMode, cloudReady, cloudMutating, cloudNeedsRefresh, refreshMoments, localDraftGuard, localGeneration } = useMoments();
    const { userProfile, getDisplayName } = useUser();
    const { t, language } = useLanguage();
    const ownName = cloudMode ? t('you') : getDisplayName(language);

    const hasRestoredDraft = Boolean(draft && (draft.content || draft.images?.length > 0 || draft.location || draft.visibility && draft.visibility!=='public'));
    const [content, setContent] = useState(() => hasRestoredDraft ? (draft.content || '') : initialPrompt);
    const [images, setImages] = useState(() => hasRestoredDraft ? (draft.images || []) : []);
    const [isPosting, setIsPosting] = useState(false);
    const [location, setLocation] = useState(() => hasRestoredDraft ? (draft.location || '') : '');
    const [showLocationPicker, setShowLocationPicker] = useState(false);
    const [customLocation, setCustomLocation] = useState('');
    const [visibility, setVisibility] = useState(() => draft?.visibility || 'public');
    const [showVisibilityPicker, setShowVisibilityPicker] = useState(false);
    const [draftBanner, setDraftBanner] = useState(hasRestoredDraft);
    const fileInputRef = useRef(null);
    const draftTimerRef=useRef(null),postingRef=useRef(false),readingRef=useRef(null);
    const [postError,setPostError]=useState(null),[draftError,setDraftError]=useState(null),[imageError,setImageError]=useState(null);
    const [readingImages,setReadingImages]=useState(false);
    const {persist,publish}=useMomentDraftSession({guard:localDraftGuard,saveDraft,createPost,generation:localGeneration});
    const draftValue=useCallback(()=>({content,images,location,visibility}),[content,images,location,visibility]);
    const localValue=useCallback(()=>content||images.length||location||visibility!=='public'?draftValue():null,[content,images,location,visibility,draftValue]);
    const clearTimer=()=>clearTimeout(draftTimerRef.current);
    const handleClose=useCallback(async()=>{
        if(postingRef.current||readingRef.current)return;
        if(cloudMode){
            if(content.trim()||visibility!=='public')saveDraft(draftValue());else clearDraft();
            onClose();return;
        }
        postingRef.current=true;setIsPosting(true);clearTimeout(draftTimerRef.current);
        try{
            const result=await persist(localValue());
            if(result.retired)return;
            if(result.success)onClose();else setPostError(localMomentsError(result.error,language));
        }finally{postingRef.current=false;setIsPosting(false);}
    },[cloudMode,content,visibility,saveDraft,clearDraft,draftValue,persist,localValue,language,onClose]);
    const trapRef=useFocusTrap(true,handleClose);
    const cloudBlocked=cloudMode&&(!cloudReady||cloudMutating||cloudNeedsRefresh);
    const visibilityOptions=cloudMode?CLOUD_VISIBILITY_OPTIONS:VISIBILITY_OPTIONS;
    useEffect(()=>{
        if(!draftBanner)return undefined;
        const timer=setTimeout(()=>setDraftBanner(false),3000);return ()=>clearTimeout(timer);
    },[draftBanner]);
    useEffect(()=>{
        if(!cloudMode)return;
        if(content.trim()||visibility!=='public')saveDraft(draftValue());else clearDraft();
    },[cloudMode,content,visibility,draftValue,saveDraft,clearDraft]);
    useEffect(()=>{
        if(cloudMode||postingRef.current)return undefined;
        const value=localValue();
        draftTimerRef.current=setTimeout(async()=>{
            const result=await persist(value);
            if(!result.retired&&result.error!=='local_moments_cancelled')setDraftError(result.success?null:localMomentsError(result.error,language));
        },500);
        return ()=>clearTimeout(draftTimerRef.current);
    },[cloudMode,localValue,persist,language]);
    useEffect(()=>()=>{readingRef.current?.abort();readingRef.current=null;},[localGeneration]);
    const handleImageSelect=async(e)=>{
        const files=Array.from(e.target.files??[]).slice(0,Math.max(0,9-images.length));e.target.value='';
        if(!files.length||readingRef.current||postingRef.current)return;
        const controller=new AbortController();readingRef.current=controller;setReadingImages(true);setImageError(null);
        try{
            const accepted=[];let failures=0;
            for(const file of files){
                if(controller.signal.aborted)return;
                try{accepted.push(await decodeMomentPhoto(file,controller.signal));}catch{if(controller.signal.aborted)return;failures++;}
            }
            if(controller.signal.aborted||readingRef.current!==controller)return;
            setImages(prev=>[...prev,...accepted].slice(0,9));
            if(failures)setImageError(language==='zh'?'部分图片无法读取或过大，未添加失败的图片。':'Some photos could not be decoded or were too large; they were not added.');
        }finally{if(readingRef.current===controller){readingRef.current=null;setReadingImages(false);}}
    };
    const cancelImageRead=()=>{readingRef.current?.abort();readingRef.current=null;setReadingImages(false);};
    const removeImage=index=>{if(!postingRef.current&&!readingRef.current)setImages(prev=>prev.filter((_,i)=>i!==index));};
    const handlePost=async()=>{
        if(postingRef.current||readingRef.current||cloudBlocked||(!content.trim()&&!images.length))return;
        postingRef.current=true;setIsPosting(true);setPostError(null);clearTimer();
        try{
            const options={location:location||null,visibility,visibleTo:null,hiddenFrom:null};
            let result;
            if(cloudMode){saveDraft(draftValue());result=await createPost(content.trim(),images,null,'user-me',options);}
            else result=await publish(content.trim(),images,options);
            if(result?.retired)return;
            if(!result?.success){setPostError(cloudMode?(result?.error||'Cloud post was not confirmed'):localMomentsError(result?.error,language));return;}
            if(cloudMode)clearDraft();
            setContent('');setImages([]);setLocation('');setVisibility('public');setDraftBanner(false);
            onClose();
        }catch(error){setPostError(cloudMode?(error?.message||'Post failed'):localMomentsError('local_moments_save_failed',language));}
        finally{postingRef.current=false;setIsPosting(false);}
    };
    const handleDiscard=async()=>{
        if(postingRef.current||readingRef.current)return;
        postingRef.current=true;setIsPosting(true);clearTimer();
        try{
            if(cloudMode)clearDraft();
            else{
                const result=await persist(null);
                if(result.retired)return;
                if(!result.success){setPostError(localMomentsError(result.error,language));return;}
            }
            setContent('');setImages([]);setLocation('');setVisibility('public');setDraftBanner(false);setDraftError(null);setPostError(null);
        }finally{postingRef.current=false;setIsPosting(false);}
    };

    const selectLocation = (loc) => {
        setLocation(language === 'zh' ? loc.zh : loc.en);
        setShowLocationPicker(false);
    };

    const handleCustomLocation = () => {
        if (customLocation.trim()) {
            setLocation(customLocation.trim());
            setCustomLocation('');
            setShowLocationPicker(false);
        }
    };

    const getVisibilityLabel = () => {
        const opt = visibilityOptions.find(o => o.value === visibility);
        return opt ? (language === 'zh' ? opt.zh : opt.en) : '';
    };

    return (
        <div ref={trapRef} tabIndex={-1} className="fixed inset-0 z-50 bg-[var(--color-bg-white)] flex flex-col" role="dialog" aria-modal="true" aria-labelledby="post-composer-title">
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                <button
                    type="button"
                    onClick={handleClose}
                    disabled={isPosting || readingImages}
                    aria-label={t('close') || 'Close'}
                    className="min-h-11 min-w-11 text-[var(--color-text-muted)]"
                >
                    <X size={24} />
                </button>
                <h3 id="post-composer-title" className="font-medium text-[17px]">{t('new_post') || 'New Moment'}</h3>
                <button
                    type="button"
                    onClick={handlePost}
                    disabled={isPosting || readingImages || cloudBlocked || (!content.trim() && images.length === 0)}
                    className={cn(
                        "min-h-11 px-4 py-1.5 rounded-full font-medium text-[14px] transition-all",
                        content.trim() || images.length > 0
                            ? "bg-[var(--color-primary)] text-white"
                            : "bg-[var(--color-bg-app)] text-[var(--color-text-muted)]"
                    )}
                >
                    {t('post') || 'Post'}
                </button>
            </div>

            {/* User Info */}
            <div className="flex items-center gap-3 p-4">
                <div className="w-10 h-10 rounded-full overflow-hidden bg-[var(--color-primary)]">
                    <ProfileAvatar src={cloudMode ? null : userProfile.avatar} alt={ownName} fallback={
                        <div className="w-full h-full flex items-center justify-center text-white font-bold">
                            {ownName.charAt(0).toUpperCase()}
                        </div>
                    } />
                </div>
                <div className="flex flex-col">
                    <span className="font-medium text-[var(--color-text-main)]">
                        {ownName}
                    </span>
                    {/* Visibility Selector */}
                    <button
                        onClick={() => setShowVisibilityPicker(!showVisibilityPicker)}
                        disabled={isPosting || readingImages}
                        aria-label={getVisibilityLabel()}
                        className="flex items-center gap-1 text-[12px] text-[var(--color-text-muted)] mt-0.5"
                    >
                        <Eye size={12} />
                        <span>{getVisibilityLabel()}</span>
                        <ChevronDown size={12} />
                    </button>
                </div>
            </div>

            {/* Visibility Picker Dropdown */}
            {showVisibilityPicker && (
                <div className="mx-4 mb-2 bg-[var(--color-bg-app)] rounded-lg overflow-hidden border border-[var(--color-border)]">
                    {visibilityOptions.map(opt => (
                        <button
                            key={opt.value}
                            onClick={() => {
                                setVisibility(opt.value);
                                setShowVisibilityPicker(false);
                            }}
                            className={cn(
                                "w-full flex items-center gap-3 px-4 py-3 text-left transition-colors",
                                visibility === opt.value ? "bg-[var(--color-primary)]/10" : "hover:bg-[var(--color-bg-hover)]"
                            )}
                        >
                            <span className="text-[18px]">{opt.icon}</span>
                            <span className="flex-1 text-[14px]">
                                {language === 'zh' ? opt.zh : opt.en}
                            </span>
                            {visibility === opt.value && (
                                <Check size={18} className="text-[var(--color-primary)]" />
                            )}
                        </button>
                    ))}
                </div>
            )}

            {/* Draft Banner */}
            {draftBanner && (
                <div className="mx-4 mb-2 flex items-center justify-between bg-[var(--color-primary)]/10 rounded-lg px-3 py-2">
                    <span className="text-[13px] text-[var(--color-primary)]">
                        {t('draft_restored') || 'Draft restored'}
                    </span>
                    <button
                        onClick={handleDiscard}
                        disabled={isPosting || readingImages}
                        className="text-[12px] text-[var(--color-text-muted)] underline ml-3"
                    >
                        {t('discard_draft') || 'Discard'}
                    </button>
                </div>
            )}

            {cloudMode && <p className="px-4 pb-2 text-[12px] text-[var(--color-text-muted)]">{language === 'zh' ? '云端动态目前仅支持文本，不会上传图片或位置。' : 'Cloud moments currently support text only, not photos or location.'}</p>}
            {(postError||draftError||imageError) && <p role="alert" className="px-4 pb-2 text-sm text-red-500">{postError||draftError||imageError}</p>}
            {!cloudMode&&(postError||draftError)&&<button type="button" disabled={isPosting||readingImages} onClick={onClose} className="mx-4 mb-2 text-left text-sm text-[var(--color-text-muted)]">{language==='zh'?'不覆盖已保存草稿，关闭当前表单':'Close without overwriting the saved draft'}</button>}
            {readingImages&&<button type="button" onClick={cancelImageRead} className="mx-4 mb-2 text-left text-sm text-[var(--color-primary)]">{language==='zh'?'取消读取图片':'Cancel reading photos'}</button>}
            {cloudMode && cloudNeedsRefresh && <button type="button" onClick={() => void refreshMoments()} className="mx-4 mb-2 text-left text-sm text-[var(--color-primary)]">{language === 'zh' ? '刷新云端动态后重试' : 'Refresh cloud moments before retrying'}</button>}
            {/* Content Area */}
            <div className="flex-1 overflow-y-auto px-4">
                <textarea
                    value={content}
                    disabled={isPosting || readingImages}
                    maxLength={cloudMode ? 8000 : undefined}
                    onChange={(e) => setContent(e.target.value)}
                    placeholder={t('whats_new') || "What's on your mind?"}
                    className="w-full h-40 resize-none outline-none text-[16px] placeholder:text-[var(--color-text-light)]"
                    data-autofocus="true"
                />

                {/* Image Grid Preview */}
                {images.length > 0 && (
                    <div className={cn(
                        "grid gap-2 mt-4",
                        images.length === 1 && "grid-cols-1",
                        images.length === 2 && "grid-cols-2",
                        images.length >= 3 && "grid-cols-3"
                    )}>
                        {images.map((img, index) => (
                            <div key={index} className="relative aspect-square">
                                <img
                                    src={img}
                                    alt=""
                                    className="w-full h-full object-cover rounded-lg"
                                />
                                <button
                                    disabled={isPosting||readingImages}
                                    onClick={() => removeImage(index)}
                                    className="absolute top-1 right-1 w-6 h-6 bg-black/50 rounded-full flex items-center justify-center text-white"
                                >
                                    <X size={14} />
                                </button>
                            </div>
                        ))}
                    </div>
                )}

                {/* Location Display */}
                {location && (
                    <div className="flex items-center gap-2 mt-4 text-[var(--color-primary)]">
                        <MapPin size={16} />
                        <span className="text-[14px]">{location}</span>
                        <button
                            disabled={isPosting||readingImages}
                            onClick={() => setLocation('')}
                            className="ml-auto text-[var(--color-text-muted)]"
                        >
                            <X size={16} />
                        </button>
                    </div>
                )}
            </div>

            {/* Location Picker Modal */}
            {showLocationPicker && (
                <div className="absolute inset-0 bg-[var(--color-bg-white)] z-10 flex flex-col">
                    <div className="flex items-center justify-between px-4 py-3 border-b border-[var(--color-border)]">
                        <button onClick={() => setShowLocationPicker(false)} className="text-[var(--color-text-muted)]">
                            <X size={24} />
                        </button>
                        <h3 className="font-medium text-[17px]">{t('add_location') || 'Add Location'}</h3>
                        <div className="w-6" />
                    </div>

                    {/* Custom Location Input */}
                    <div className="p-4 border-b border-[var(--color-border)]">
                        <div className="flex gap-2">
                            <input
                                type="text"
                                value={customLocation}
                                onChange={(e) => setCustomLocation(e.target.value)}
                                placeholder={language === 'zh' ? '输入自定义位置...' : 'Enter custom location...'}
                                className="flex-1 px-3 py-2 bg-[var(--color-bg-app)] rounded-lg text-[14px] outline-none"
                            />
                            <button
                                onClick={handleCustomLocation}
                                disabled={isPosting||readingImages||!customLocation.trim()}
                                className={cn(
                                    "px-4 py-2 rounded-lg text-[14px] font-medium",
                                    customLocation.trim()
                                        ? "bg-[var(--color-primary)] text-white"
                                        : "bg-[var(--color-bg-app)] text-[var(--color-text-muted)]"
                                )}
                            >
                                {t('confirm') || 'OK'}
                            </button>
                        </div>
                    </div>

                    {/* Preset Locations */}
                    <div className="flex-1 overflow-y-auto">
                        {PRESET_LOCATIONS.map((loc) => (
                            <button
                                key={loc.en}
                                disabled={isPosting||readingImages}
                                onClick={() => selectLocation(loc)}
                                className="w-full flex items-center gap-3 px-4 py-3 border-b border-[var(--color-border-light)] hover:bg-[var(--color-bg-app)]"
                            >
                                <MapPin size={18} className="text-[var(--color-text-muted)]" />
                                <span className="text-[14px]">{language === 'zh' ? loc.zh : loc.en}</span>
                            </button>
                        ))}
                    </div>
                </div>
            )}

            {/* Bottom Actions */}
            {!cloudMode && <div className="border-t border-[var(--color-border)] px-4 py-3 flex gap-2">
                <input
                    type="file"
                    ref={fileInputRef}
                    accept="image/*"
                    multiple
                    onChange={handleImageSelect}
                    className="hidden"
                />
                <button
                    disabled={isPosting||readingImages||images.length>=9}
                    onClick={() => fileInputRef.current?.click()}
                    className={cn(
                        "flex items-center gap-2 px-4 py-2 rounded-lg transition-colors",
                        images.length >= 9
                            ? "text-[var(--color-text-light)]"
                            : "text-[var(--color-primary)] hover:bg-[var(--color-bg-app)]"
                    )}
                >
                    <ImageIcon size={20} />
                    <span className="text-[14px]">
                        {t('add_photos') || 'Photos'} {images.length > 0 && `(${images.length}/9)`}
                    </span>
                </button>

                <button
                    disabled={isPosting||readingImages}
                    onClick={() => setShowLocationPicker(true)}
                    className={cn(
                        "flex items-center gap-2 px-4 py-2 rounded-lg transition-colors",
                        location
                            ? "text-[var(--color-primary)]"
                            : "text-[var(--color-text-muted)] hover:bg-[var(--color-bg-app)]"
                    )}
                >
                    <MapPin size={20} />
                    <span className="text-[14px]">{t('location') || 'Location'}</span>
                </button>
            </div>}
        </div>
    );
}
