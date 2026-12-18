import { useCallback, useState } from 'react';

export function useLocalStorage(key, initialValue) {
    // Get from local storage then use state
    const [storedValue, setStoredValue] = useState(() => {
        try {
            const item = window.localStorage.getItem(key);
            return item ? JSON.parse(item) : initialValue;
        } catch (error) {
            console.error(error);
            return initialValue;
        }
    });

    // Return a wrapped version of useState's setter function that ...
    // ... persists the new value to localStorage.
    const setValue = useCallback((value) => {
        setStoredValue(current => {
            // React can run this updater after setValue has returned.
            try {
                const valueToStore = value instanceof Function ? value(current) : value;
                window.localStorage.setItem(key, JSON.stringify(valueToStore));
                return valueToStore;
            } catch (error) {
                console.error(error);
                return current;
            }
        });
    }, [key]);

    return [storedValue, setValue];
}
