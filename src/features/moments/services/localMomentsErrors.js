export function localMomentsError(error,language){
    const zh=language==='zh';
    switch(error){
        case 'local_data_busy':return zh?'已有本地数据操作正在进行，请完成后重试。':'Another local data operation is in progress. Wait for it to finish.';
        case 'local_moments_unavailable':return zh?'本地朋友圈记录暂不可用，已保留原始数据。':'Local moments data is unavailable. The original record was retained.';
        case 'local_moments_save_failed':return zh?'未能保存动态，请检查本地存储后重试。':'Moment not saved. Check local storage and try again.';
        case 'local_moments_chat_busy':return zh?'会话正在忙碌，未发送分享。':'The conversation is busy; the share was not sent.';
        case 'local_moments_chat_unknown':return zh?'无法确认分享是否已加入会话，请先查看会话，避免重复发送。':'The chat append was not confirmed. Check the conversation before sending again.';
        case 'local_moments_empty':return zh?'动态内容为空或不可用。':'Moment content is empty or unavailable.';
        case 'local_moments_cancelled':return zh?'本次操作已取消。':'This action was cancelled.';
        default:return zh?'动态或草稿已变化，未覆盖当前记录。请重新打开后重试。':'The moment or draft changed. Nothing was overwritten; reopen it and try again.';
    }
}
