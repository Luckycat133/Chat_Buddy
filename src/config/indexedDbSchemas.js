import { mainStoreSchema, imageStoreSchema, agentStoreSchema, memoryStoreSchema } from '../services/storage/indexedDB.js';

export const INDEXED_DB_SCHEMAS = [
    mainStoreSchema,
    imageStoreSchema,
    memoryStoreSchema,
    agentStoreSchema,
    {
        dbName: 'chat-buddy-trivia',
        version: 1,
        storeName: 'quiz_history',
        ensureSchema: (db) => {
            if (!db.objectStoreNames.contains('quiz_history')) {
                const store = db.createObjectStore('quiz_history', { keyPath: 'id' });
                store.createIndex('chatId', 'chatId', { unique: false });
                store.createIndex('personaId', 'personaId', { unique: false });
                store.createIndex('generatedAt', 'generatedAt', { unique: false });
            }
        }
    }
];
