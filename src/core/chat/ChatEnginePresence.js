import { getPresenceMap } from '../presence/PresenceService';
import { checkReEngagement } from '../presence/GreetingService';
import { getMoodMap } from '../presence/MoodService';
import { deriveTaskAutoTitle } from './ChatLifecycleCoordinator';

export function checkAutoNaming(engine, chat) {
    const title = deriveTaskAutoTitle(chat, engine.personas);
    if (title && engine.chats.find((c) => c.id === chat.id)) {
        engine.updateChat(chat.id, { name: title });
    }
}

export function startPresenceUpdates(engine, personas) {
    engine._updatePresence(personas);
    engine._presenceInterval = setInterval(() => {
        engine._updatePresence(engine.personas);
    }, 60_000);
}

export function updatePresence(engine, personas) {
    engine.presenceMap = getPresenceMap(personas);
    engine.moodMap = getMoodMap(personas, engine.presenceMap);
    engine._notify();
}

export function startGreetingChecker(engine) {
    engine._greetingInterval = setInterval(() => {
        engine._checkReEngagement();
    }, 30 * 60 * 1000);
}

export function checkReEngagementForEngine(engine) {
    const result = checkReEngagement(engine.chats, engine.personas);
    if (result) {
        console.log(`[ChatEngine] Re-engagement greeting: ${result.personaId} → chat ${result.chatId}`);
        engine.sendMessage(result.chatId, result.message, result.personaId);
    }
}
