import { mainStoreSchema, imageStoreSchema, agentStoreSchema } from '../services/storage/indexedDB.js';

export const INDEXED_DB_SCHEMAS = [
    mainStoreSchema,
    imageStoreSchema,
    {
        dbName: 'chat-buddy-memories',
        version: 1,
        storeName: 'memories',
        ensureSchema: (db) => {
            if (!db.objectStoreNames.contains('memories')) {
                const store = db.createObjectStore('memories', { keyPath: 'id' });
                store.createIndex('byCharacter', 'characterId', { unique: false });
                store.createIndex('byCharacterAndImportance', ['characterId', 'importance'], { unique: false });
            }
        }
    },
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
