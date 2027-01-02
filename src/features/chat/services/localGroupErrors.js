export function localGroupError(error,language='en'){
    const zh=language==='zh';
    switch(error){
        case 'ai_busy':return zh?'AI 正在回复，本次没有发出投票。请稍后重试。':'The AI is replying. The poll was not queued. Try again when the conversation is ready.';
        case 'local_data_busy':return zh?'已有本地数据操作正在进行，请完成后重试。':'Another local data operation is in progress. Wait for it to finish.';
        case 'Poll has expired':return zh?'投票已结束，未记录本次选择。':'This poll has ended. No vote was recorded.';
        case 'Poll not found':case 'Poll unavailable':return zh?'投票记录已变化或不可用，未修改原票。':'The poll changed or is unavailable. Your existing vote was not changed.';
        case 'chat_details_unavailable':return zh?'当前会话已替换或不可用，请重新打开或刷新。':'This conversation changed or is unavailable. Reopen or reload it.';
        case 'chat_details_invalid':return zh?'请检查群聊内容或投票选项。':'Check the group details or poll choices.';
        case 'chat_details_cancelled':return zh?'本次操作已取消。':'This action was cancelled.';
        case 'chat_details_unconfirmed':return zh?'无法确认是否加入本地保存队列，请先查看会话，勿重复提交。':'The local save queue was not confirmed. Check the conversation before submitting again.';
        default:return zh?'会话中的这一项已变化，未覆盖现有内容。':'This detail changed. The current conversation was not overwritten.';
    }
}
