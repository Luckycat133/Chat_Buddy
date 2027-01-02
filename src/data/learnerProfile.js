/** Browser-local Sensei learning record. The existing tool-owned record is
 * never rebuilt from chats or conflated with the old report-only history. */
import {
    LEARNER_PROFILE_KEY, LEARNER_PORTABLE_KEY, readEducationSnapshot, parseEducationRaw,
    text, plain, own, withEducationMutation, commitEducationRaw, educationError, notifyEducationChanged,
} from '../services/storage/educationAuthority.js';

const emptyProfile = () => ({
    mastered: [], in_progress: [], struggled_with: [], misconceptions: [], quiz_history: [],
    session_count: 0, total_time_minutes: 0,
    preferences: { language: 'zh', example_style: 'code', pace: 'normal' },
    last_active: null,
});
const lists = ['mastered', 'in_progress', 'struggled_with', 'misconceptions'];
const counts = ['session_count', 'total_time_minutes'];
const validScore = (score, total) => Number.isFinite(score) && Number.isFinite(total) &&
    score >= 0 && total > 0 && score <= total;
const validQuiz = row => plain(row) && text(row.topicId) && validScore(row.score, row.total);
const validCount = value => Number.isSafeInteger(value) && value >= 0;

/** Project compatible, partially old records without changing their bytes.
 * A damaged collection never becomes an empty writable collection. Valid
 * historical rows can still be read alongside an explicit warning. */
export function projectLearnerProfile(raw) {
    const record = parseEducationRaw(raw, {}, plain);
    const profile = {...emptyProfile(), ...(record || {})};
    if (!record) return { record: null, profile, warning: true, writable: false };
    let warning = false, writable = true;
    for (const key of lists) {
        const value = own(record, key);
        if (value === undefined) { profile[key] = []; continue; }
        if (!Array.isArray(value)) { profile[key] = []; warning = true; writable = false; continue; }
        profile[key] = [...new Set(value.filter(text))];
        if (value.some(row => !text(row))) { warning = true; writable = false; }
    }
    const history = own(record, 'quiz_history');
    if (history === undefined) profile.quiz_history = [];
    else if (!Array.isArray(history)) { profile.quiz_history = []; warning = true; writable = false; }
    else {
        profile.quiz_history = history.filter(validQuiz).map(row=>({
            ...row, percentage: Math.round((row.score / row.total) * 100),
        }));
        if (profile.quiz_history.length !== history.length) { warning = true; writable = false; }
    }
    for (const key of counts) {
        const value = own(record, key);
        if (value === undefined) { profile[key] = 0; continue; }
        const valid = key==='session_count' ? validCount(value) : Number.isFinite(value)&&value>=0;
        if (!valid) { profile[key] = 0; warning = true; writable = false; }
    }
    const preferences = own(record,'preferences');
    if (preferences !== undefined && !plain(preferences)) { warning = true; writable = false; }
    profile.preferences = {...emptyProfile().preferences, ...(plain(preferences)?preferences:{})};
    return { record, profile, warning, writable };
}

const issuedProfiles = new WeakMap();
export function getLearnerProfile() {
    const opened = readEducationSnapshot();
    const view = projectLearnerProfile(opened.learnerRaw);
    if (!view.writable) return null;
    issuedProfiles.set(view.profile, opened);
    return view.profile;
}

async function mutateLearner(change, options = {}, opened = readEducationSnapshot()) {
    options.signal?.throwIfAborted?.();
    if (!projectLearnerProfile(opened.learnerRaw).writable) throw educationError('education_read_failed');
    return withEducationMutation(current => {
        const view = projectLearnerProfile(current.learnerRaw);
        if (opened.epoch !== current.epoch || (opened.learnerRaw !== null && current.learnerRaw === null)) {
            throw educationError('education_conflict');
        }
        if (!view.writable || current.raw[LEARNER_PROFILE_KEY] === undefined) throw educationError('education_read_failed');
        // Patch current raw fields, not a presentation projection. Unknown
        // fields and previous quiz records survive unrelated progress writes.
        const base = {...emptyProfile(), ...view.record};
        const next = change(base, current);
        if (next === base) return view.profile;
        const nextRecord = {...next,last_active:new Date().toISOString()};
        const nextRaw = JSON.stringify(nextRecord);
        if (!projectLearnerProfile(nextRaw).writable) throw educationError('education_invalid_record');
        if (readEducationSnapshot().learnerRaw !== current.learnerRaw) throw educationError('education_conflict');
        commitEducationRaw(LEARNER_PROFILE_KEY, current.raw[LEARNER_PROFILE_KEY], nextRaw);
        return projectLearnerProfile(nextRaw).profile;
    }, options);
}

/** Retain the old explicit save helper only for a profile issued by this
 * reader. An arbitrary stale caller snapshot cannot replace newer history. */
export async function saveLearnerProfile(profile, options = {}) {
    const opened = issuedProfiles.get(profile);
    if (!opened) return false;
    try {
        await mutateLearner((_,current)=>{
            if (current.learnerRaw !== opened.learnerRaw) throw educationError('education_conflict');
            return profile;
        },options,opened);
        return true;
    } catch { return false; }
}

const requireTopic = topicId => {
    if (!text(topicId)) throw educationError('education_invalid_topic');
    return topicId.trim();
};
const addUnique = (list, value) => list.includes(value) ? list : [...list,value];
function mastered(profile, topicId) {
    return {
        ...profile,
        mastered: addUnique(profile.mastered,topicId),
        in_progress: profile.in_progress.filter(id=>id!==topicId),
        struggled_with: profile.struggled_with.filter(id=>id!==topicId),
    };
}
export function markAsMastered(topicId, options) {
    return mutateLearner(profile=>mastered(profile,requireTopic(topicId)),options);
}
export function markAsInProgress(topicId, options) {
    return mutateLearner(profile=>{
        const id=requireTopic(topicId);
        if (profile.mastered.includes(id)||profile.in_progress.includes(id)) return profile;
        return {...profile,in_progress:[...profile.in_progress,id]};
    },options);
}
export function recordStruggle(topicId, misconception = null, options) {
    return mutateLearner(profile=>{
        const id=requireTopic(topicId);
        if (misconception !== null && misconception !== undefined && typeof misconception!=='string') {
            throw educationError('education_invalid_record');
        }
        // This is an explicit current difficulty receipt. Do not leave a
        // previous mastery claim active after the user reports not mastering
        // the topic. Unrelated mastery and both historical ledgers remain.
        return {...profile,mastered:profile.mastered.filter(topic=>topic!==id),
            struggled_with:addUnique(profile.struggled_with,id),
            misconceptions:text(misconception) ? addUnique(profile.misconceptions,misconception) : profile.misconceptions};
    },options);
}

export function recordQuizAttempt(topicId, score, total, options) {
    return mutateLearner(profile=>{
        const id=requireTopic(topicId);
        if (!validScore(score,total)) throw educationError('education_invalid_score');
        const attempt={topicId:id,score,total,percentage:Math.round((score/total)*100),timestamp:new Date().toISOString()};
        const next={...profile,quiz_history:[...profile.quiz_history,attempt]};
        // One read, one state change, one confirmed write: the mastery
        // update cannot be overwritten by an older quiz-history preimage.
        return score/total>=0.8 ? mastered(next,id) : next;
    },options);
}

export function getLearningSummary() {
    const profile=getLearnerProfile();
    if (!profile) return null;
    return {
        masteredCount:profile.mastered.length,inProgressCount:profile.in_progress.length,
        strugglingCount:profile.struggled_with.length,quizzesTaken:profile.quiz_history.length,
        averageScore:profile.quiz_history.length ? Math.round(profile.quiz_history.reduce((sum,row)=>sum+row.percentage,0)/profile.quiz_history.length) : 0,
        recentTopics:[...new Set([...profile.mastered,...profile.in_progress])].slice(-5),
    };
}
export const hasMastered = topicId => getLearnerProfile()?.mastered.includes(topicId) ?? false;

export function resetLearnerProfile(options) {
    return withEducationMutation(current=>{
        // Remove an imported fallback first, so an interrupted reset cannot
        // cause that stale copy to replace a successfully removed real key.
        commitEducationRaw(LEARNER_PORTABLE_KEY,current.raw[LEARNER_PORTABLE_KEY],null);
        commitEducationRaw(LEARNER_PROFILE_KEY,current.raw[LEARNER_PROFILE_KEY],null);
        notifyEducationChanged(true);
        return emptyProfile();
    },options);
}

export default {getLearnerProfile,saveLearnerProfile,markAsMastered,markAsInProgress,recordStruggle,
    recordQuizAttempt,getLearningSummary,hasMastered,resetLearnerProfile};
